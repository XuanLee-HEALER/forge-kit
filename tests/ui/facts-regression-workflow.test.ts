import { expect, test } from "bun:test";
import { realpathSync, renameSync } from "node:fs";
import { join } from "node:path";
import { recordReview } from "../../src/ledger/review/review-record";
import type { workflow } from "../../src/ui/projections/workflow";
import { bootstrap } from "../helpers/sandbox";
import { success, withAsyncLifecycle } from "../helpers/lifecycle-fixture";
import { create } from "../helpers/verification-waiver";
import { fixtureTime, httpFixture, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

type Workflow = ReturnType<typeof workflow> & { freshness: { stale: boolean; refreshing: boolean } };

async function fresh(f: ReturnType<typeof httpFixture>, server: ReturnType<typeof f.start>, id: string) {
  const deadline = performance.now() + 12_000;
  do {
    const result = await f.json<Workflow>(server, taskPath("facts", id) + "/workflow");
    if (!result.freshness.stale && !result.freshness.refreshing) return result;
    await Bun.sleep(25);
  } while (performance.now() < deadline);
  throw new Error("Workflow did not converge");
}

function register(f: ReturnType<typeof httpFixture>, root: string) {
  f.registry([
    {
      id: "facts",
      name: "facts",
      root: realpathSync(root),
      registered_at: fixtureTime,
      last_seen_at: fixtureTime,
    },
  ]);
  return f.start();
}

test("N05 native blocked and incomplete review conclusions, issue IDs and pending review waiver remain visible", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f, "facts");
    const id = "review-facts";
    w.ledger.openTask({
      task_id: id,
      title: id,
      session_id: "fixture-main",
      depth: "targeted",
      endpoint: "local",
    });
    w.attach(id);
    const api = w.clone();
    w.attach(id, api);
    w.freeze(id);
    const review = (mount: typeof w.app, status: "blocked" | "incomplete") => {
      const path = join(w.workspace.path, ".workbench/runs", id, mount.repo + ".md");
      writeFixtureFile(path, "Fixture review report.");
      return recordReview(w.ledger, id, {
        repo: mount.repo,
        branch: mount.branch,
        base: mount.base,
        head: mount.head,
        role: "quality",
        status,
        report: path,
        summary: "Fixture report",
        ...(status === "blocked" ? { risk: "L1", openIssues: "Q-1,Q-2" } : {}),
      });
    };
    const blocked = review(w.app, "blocked");
    const incomplete = review(api, "incomplete");
    const waiver = JSON.parse(
      w.cli(
        "waiver",
        "create",
        "--task",
        id,
        "--repo",
        w.app.repo,
        "--review",
        String(blocked.seq),
        "--disposition",
        "wont_fix",
        "--reason",
        "Accept fixture risk",
        "--revisit",
        "Revisit on change",
      ),
    );
    const server = register(f, w.workspace.path);
    const page = await fresh(f, server, id);
    const rounds = page.review.flatMap(({ rounds }) => rounds);
    expect(rounds.find(({ seq, repo }) => seq === blocked.seq && repo === w.app.repo)).toMatchObject({
      status: "fail",
      report_status: "blocked",
      open_issues: ["Q-1", "Q-2"],
      blocker: ["Q-1", "Q-2"],
    });
    expect(rounds.find(({ seq, repo }) => seq === incomplete.seq && repo === api.repo)).toMatchObject({
      status: "fail",
      report_status: "incomplete",
      blocker: null,
    });
    expect(page.gaps.approvals).toContainEqual(
      expect.objectContaining({ id: waiver.waiver_id, status: "PENDING" }),
    );
    w.cli("waiver", "revoke", waiver.waiver_id);
    const revoked = await fresh(f, register(f, w.workspace.path), id);
    expect(revoked.gaps.approvals.map(({ id }) => id)).not.toContain(waiver.waiver_id);
  } finally {
    await f.close();
  }
}, 60_000);

test("N05 baseline waiver pending approval disappears after operator approval", async () => {
  await withAsyncLifecycle(bootstrap, async (f) => {
    const t = f.open(f.initRepo("service"), "baseline-facts");
    t.review();
    expect(t.verify().code).toBe(1);
    const waiver = success(create(f, t));
    const http = httpFixture();
    try {
      const pending = await fresh(http, register(http, f.s.work), t.id);
      expect(pending.gaps.approvals).toContainEqual(
        expect.objectContaining({ id: waiver.waiver_id, status: "PENDING" }),
      );
      f.approve(waiver.waiver_id);
      const approved = await fresh(http, register(http, f.s.work), t.id);
      expect(approved.gaps.approvals.map(({ id }) => id)).not.toContain(waiver.waiver_id);
    } finally {
      await http.close();
    }
  });
}, 60_000);

for (const child of [false, true])
  test("N05 closed multi-repo task retains each repository's review watermarks, child=" + child, async () => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f, "facts");
      const id = "repo-watermarks";
      const api = w.clone();
      if (child) w.git(api.dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      if (child)
        w.ledger.openTask({
          task_id: "parent-watermarks",
          title: "Parent",
          session_id: "fixture-parent",
          endpoint: "local",
          depth: "targeted",
        });
      w.ledger.openTask({
        task_id: id,
        title: id,
        endpoint: "local",
        depth: "targeted",
        ...(child ? { parent_task_id: "parent-watermarks", session_id: "fixture-child" } : {}),
      });
      w.attach(id);
      w.attach(id, api);
      const first = w.freeze(id);
      w.cli("amend", id, "--scope", "tech_spec", "--repo", w.app.repo, "--reason", "Fixture amendment");
      const second = w.freeze(id);
      w.evidence(id, second, w.app);
      w.evidence(id, second, api);
      const live = await fresh(f, register(f, w.workspace.path), id);
      const app = live.spec!.repos.find(({ repo }) => repo === w.app.repo)!;
      const sibling = live.spec!.repos.find(({ repo }) => repo === api.repo)!;
      expect(app.review_floor_seq).toMatchObject({ quality: second });
      expect(sibling.review_floor_seq).toMatchObject({ quality: first });
      expect(app.amend_seq).not.toBeNull();
      expect(sibling.amend_seq).toBeNull();
      w.ledger.closeTask({ task_id: id, archive: false, ...(child ? { session_id: "fixture-child" } : {}) });
      const closed = await fresh(f, register(f, w.workspace.path), id);
      expect(closed.task.status).toBe("CLOSED");
      expect(closed.spec!.repos).toEqual(live.spec!.repos);
    } finally {
      await f.close();
    }
  }, 60_000);

test("N05 unknown checkout roles remain unknown and recover once the checkout returns", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f, "facts");
    const id = "missing-facts";
    w.open(id);
    const seq = w.freeze(id);
    w.evidence(id, seq);
    const baseline = await fresh(f, register(f, w.workspace.path), id);
    expect(baseline.review).toContainEqual(
      expect.objectContaining({ required_roles: ["quality"], recorded_roles: ["quality"] }),
    );
    const dotGit = join(w.app.dir, ".git");
    const hidden = join(w.app.dir, "fixture-hidden-git");
    renameSync(dotGit, hidden);
    try {
      const unknown = await fresh(f, register(f, w.workspace.path), id);
      expect(unknown.readiness?.attachments).toContainEqual(
        expect.objectContaining({ repo: w.app.repo, result: null }),
      );
      expect(unknown.review).toContainEqual(
        expect.objectContaining({
          repo: w.app.repo,
          head_sha: null,
          required_roles: null,
          recorded_roles: null,
        }),
      );
    } finally {
      renameSync(hidden, dotGit);
    }
    const restored = await fresh(f, register(f, w.workspace.path), id);
    expect(restored.review).toEqual(baseline.review);
  } finally {
    await f.close();
  }
}, 60_000);
