import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { bindingRoles } from "../../src/ledger/spec/review-floors";
import { historicalReviewBindings } from "../../src/ledger/spec/spec-state";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { costArchive, exclusiveParent } from "../audit/cost-rollup-fixture";
import { withLegacyLedger } from "../helpers/legacy-ledger";
import { parentSession, withParentFixture } from "../ledger/parent-fixture";
import { type ClosedDetail, closedReadProbe, historicClose } from "./closed-gate-fixture";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

test.each([false, true])(
  "T03 unselected legacy sibling retains original review history after closure (recorded worktree: %s)",
  async (recordedWorktree) => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const api = w.clone();
      const { ledger, app } = w;
      const root = w.workspace.path;
      const task = "legacy-sibling";
      const alias = "app-link";
      symlinkSync(app.dir, join(root, alias));
      openTask(ledger, task);
      // Reproduce the legacy writer's literal attachment, then use current public writers.
      const worktree = recordedWorktree ? app.dir : null;
      const attachedAt = new Date().toISOString();
      withImmediateTx(ledger.db, () => {
        ledger.db
          .query(
            "INSERT INTO task_repos(repo,branch,worktree,task_id,base_sha,head_sha,attached_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(alias, app.branch, worktree, task, app.base, app.head, attachedAt);
        appendEventInTx(ledger.db, {
          task_id: task,
          event_type: "REPO_ATTACHED",
          actor: "agent",
          repo: alias,
          branch: app.branch,
          sha: app.head,
          ts: attachedAt,
          payload: { worktree, base_sha: app.base, head_sha: app.head },
        });
      });
      w.attach(task, api);
      const first = w.freeze(task);
      w.evidence(task, first, app);
      const original = ledger.getTaskEvents(task).filter((event) => event.event_type === "EVIDENCE_CAPTURED");
      expect(original).toHaveLength(2);
      const [review, verify] = original;
      expect(JSON.parse(review.payload_json)).toMatchObject({
        kind: "review",
        meta: { review_floor_seq: first, freeze_seq: first },
      });
      w.cli("amend", task, "--scope", "tech_spec", "--repo", api.repo, "--reason", "Fixture design revision");
      const amendment = ledger.getTaskEvents(task).at(-1)!;
      expect(JSON.parse(amendment.payload_json).repos).toEqual([api.repo]);
      const revised = w.freeze(task);
      expect(revised).toBeGreaterThan(first);
      const appFloors = { business: first, quality: first, comments: first, simplify: first };
      const apiFloors = { ...appFloors, quality: revised, simplify: revised };
      const assertFloors = () => {
        const binding = historicalReviewBindings(ledger, task).get(revised)!;
        expect(bindingRoles(binding, app.repo)).toEqual(appFloors);
        expect(bindingRoles(binding, api.repo)).toEqual(apiFloors);
      };
      assertFloors();
      w.evidence(task, revised, api);
      // A new task-level verification is required independently of the retained review.
      ledger.recordEvidence({
        task_id: task,
        repo: app.repo,
        branch: app.branch,
        sha: app.head,
        kind: "verify",
        source: "tool",
        actor: "tool",
        status: "pass",
        summary: "Fixture verification after amendment",
        meta: { ...JSON.parse(verify.payload_json).meta, freeze_seq: revised },
      });
      const route = taskPath("gates", task);
      f.registry();
      const liveServer = f.start();
      const live = await f.json<TaskDetail>(liveServer, route);
      const siblingReview = (detail: TaskDetail) => {
        const entry = detail.attachment_evidence.find(({ repo }) => repo === app.repo);
        if (!entry) throw new Error("Missing legacy sibling attachment");
        return entry.evidence_summary.review;
      };
      const retained = siblingReview(live);
      expect(retained).toMatchObject({
        state: "fresh",
        pass_count: 1,
        latest_pass: { repo: app.repo, sha: app.head, freeze_seq: first, role: "quality", ts: review.ts },
      });
      await liveServer.stop(true);
      w.cli("close", task, "--no-archive");
      expect(ledger.getTask(task)?.status).toBe("CLOSED");
      unlinkSync(join(root, alias));
      renameSync(app.dir, join(root, "retired-app"));
      renameSync(api.dir, join(root, "retired-api"));
      assertFloors();
      const archivedServer = f.start();
      const probe = closedReadProbe(root, [app.repo, alias, api.repo, "retired-app", "retired-api"]);
      try {
        for (const temperature of ["cold", "cached"]) {
          const closed = await f.json<ClosedDetail>(archivedServer, route);
          expect(closed.closure.status).toBe("available");
          expect(siblingReview(closed)).toEqual({ ...retained, state: "passed" });
          probe.assertClosed(temperature + " legacy sibling archive");
          probe.reset();
        }
      } finally {
        probe.restore();
        await archivedServer.stop(true);
      }
    } finally {
      await f.close();
    }
  },
  45_000,
);

test("T08 Observatory reads a v6 archived ledger and cost without migrating or changing bytes", async () => {
  const f = httpFixture();
  try {
    const source = f.workspace("source");
    const history = f.workspace("historical", { missing: true });
    const task = "old-v6-archive";
    openTask(source.ledger!, task);
    const event = historicClose(source.ledger!, task, { summary: "Original v6 closure" });
    withLegacyLedger(source.path, () => {
      const db = new Database(source.dbPath, { readonly: true });
      try {
        writeFixtureFile(history.dbPath, db.serialize());
      } finally {
        db.close();
      }
    });
    const db = new Database(history.dbPath, { create: false });
    try {
      db.run("PRAGMA journal_mode=DELETE");
      expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 6 });
    } finally {
      db.close();
    }
    const auditPath = (id: string, file = "") => join(history.path, ".workbench/audit", id, file);
    const cost = costArchive({ path: auditPath }, task, [exclusiveParent]);
    const original = [readFileSync(history.dbPath), readFileSync(auditPath(task, "summary.json"))];
    f.registry([f.entries[1]]);
    const server = f.start();
    const route = taskPath("historical", task);
    const overview = await f.json<Overview>(server, instancePath("historical") + "/overview");
    expect(overview.archived_tasks).toEqual([
      expect.objectContaining({
        task_id: task,
        status: "CLOSED",
        closure: {
          status: "missing",
          captured_at: null,
          endpoint: null,
          force_incomplete: false,
          force_reason: null,
        },
      }),
    ]);
    expect(await f.json<ClosedDetail>(server, route)).toMatchObject({
      closure: { status: "missing" },
      readiness: null,
      stages: [],
      evidence_summary: { overall: { state: "archived" } },
      milestones: expect.arrayContaining([
        expect.objectContaining({ seq: event.seq, summary: "Original v6 closure" }),
      ]),
    });
    expect(await f.json(server, route + "/verify-chain")).toMatchObject({ ok: true });
    expect(await f.json(server, route + "/cost")).toMatchObject({ usage: cost.usage });
    expect([readFileSync(history.dbPath), readFileSync(auditPath(task, "summary.json"))]).toEqual(original);
  } finally {
    await f.close();
  }
});

test("T08 independently completed release enters Observatory as historical archive", async () => {
  await withParentFixture(async (fixture) => {
    const f = httpFixture();
    try {
      fixture.config.extensions.delivery.endpoint = "pr";
      fixture.configure();
      const task = "batch-completed";
      const app = fixture.repo("app");
      const branch = "feature/release";
      app.git("branch", branch, app.base);
      const sha = app.commit(branch, "batch-candidate");
      app.git("remote", "set-url", "origin", "https://github.com/fixture/app.git");
      app.git("remote", "set-url", "--push", "origin", app.bare);
      const hostedPR = join(fixture.s.root, "pr.json");
      const pr = {
        url: "https://github.com/fixture/app/pull/1",
        state: "OPEN",
        headRefName: branch,
        baseRefName: "main",
        headRefOid: sha,
        isCrossRepository: false,
        headRepository: { name: "app" },
        headRepositoryOwner: { login: "fixture" },
      };
      // Only the external host is simulated. Git, Forge CLI, persistence, and Observatory HTTP are real.
      writeFixtureFile(hostedPR, JSON.stringify(pr));
      writeFileSync(
        join(fixture.s.bin, "gh"),
        `#!/usr/bin/env bun
const [group, operation] = process.argv.slice(2);
if (group === "pr" && operation === "view") console.log(await Bun.file(${JSON.stringify(hostedPR)}).text());
else if (group === "pr" && operation === "checks") console.log('[{"name":"fixture-ci","bucket":"pass"}]');
else if (group === "pr" && operation === "list") console.log("[]");
else process.exit(2);
`,
        { mode: 0o755 },
      );
      fixture.open(
        parentSession,
        task,
        "pr",
        "--repo",
        "app",
        "--branch",
        branch,
        "--base",
        app.base,
        "--head",
        sha,
      );
      fixture.completeEvidence(parentSession, task, app, branch);
      fixture.ledger(parentSession, "pr-sync", task, "--repo", "app", "--branch", branch, "--pr", "1");
      fixture.ledger(parentSession, "handoff", task);
      const { release_id } = fixture.ledger(
        parentSession,
        "release",
        "create",
        "--tasks",
        task,
        "--title",
        "Batch fixture",
      );
      app.git("switch", "main");
      app.git("merge", "--ff-only", branch);
      app.git("push", "origin", "main");
      writeFixtureFile(hostedPR, JSON.stringify({ ...pr, state: "MERGED" }));
      expect(fixture.ledger(parentSession, "release", "verify", release_id)).toMatchObject({ ok: true });
      expect(
        fixture.ledger(parentSession, "release", "complete", release_id, "--summary", "Batch fixture merged"),
      ).toMatchObject({
        ok: true,
        status: "COMPLETED",
        task_ids: [task],
      });
      const status = fixture.status(task);
      const close = status.events.find((event: { event_type: string }) => event.event_type === "TASK_CLOSED");
      expect(JSON.parse(close.payload_json)).toEqual({
        release_id,
        runbook_id: null,
        summary: "Batch fixture merged",
      });

      const root = realpathSync(fixture.s.work);
      f.registry([
        { id: "batch", name: "Batch fixture", root, registered_at: fixtureTime, last_seen_at: fixtureTime },
      ]);
      const server = f.start();
      const detail = await f.json<ClosedDetail>(server, taskPath("batch", task));
      expect(detail).toMatchObject({
        task: { task_id: task, status: "CLOSED" },
        closure: { status: "missing" },
        readiness: null,
        stages: [],
        evidence_summary: { overall: { state: "archived" } },
        milestones: expect.arrayContaining([
          expect.objectContaining({ seq: close.seq, summary: "Batch fixture merged" }),
        ]),
        delivery: expect.arrayContaining([
          expect.objectContaining({ stage: "pr", status: "pass", head_sha: sha }),
        ]),
      });
      const overview = await f.json<Overview>(server, instancePath("batch") + "/overview");
      expect(overview.archived_tasks).toEqual([
        expect.objectContaining({
          task_id: task,
          closure: detail.closure,
          evidence_summary: detail.evidence_summary,
        }),
      ]);
      expect(overview.archived_tasks[0]).not.toHaveProperty("gap_count");
    } finally {
      await f.close();
    }
  });
}, 45_000);
