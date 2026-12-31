import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { prune } from "../../src/ledger/delivery/archive";
import { checkReadiness } from "../../src/ledger/readiness/readiness";
import { recordReview } from "../../src/ledger/review/review-record";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import type { Instance, Overview, StageId, TaskDetail } from "../../ui/src/contracts";
import { developerGit } from "../helpers/git-tool";
import { isolateHome } from "../helpers/hermetic";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { activeDetail, expectStageContract, installProjectionSkills } from "./projection-fixture";
import { seedApproval } from "./sse-fixture";
import { reviewSession } from "../helpers/review-session";

isolateHome();

test("H05 projects the true attention queue, instance health, activity, retained archive and pruned history", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    f.workspace("unreadable", { missing: true });
    f.workspace("offline", { offline: true });
    const ledger = a.ledger!;
    const taskId = "audit-task";
    openTask(ledger, taskId);
    openTask(ledger, "active-handoff");
    openTask(ledger, "archived-closed");
    openTask(ledger, "archived-cancelled");
    ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id='active-handoff'").run();
    ledger.closeTask({
      task_id: "archived-closed",
      archive: false,
      forceIncomplete: true,
      forceReason: "fixture archive",
    });
    ledger.cancelTask({ task_id: "archived-cancelled", reason: "fixture archive" });
    ledger.recordBlocker({
      task_id: taskId,
      action: "open",
      blocker_id: "b-open",
      summary: "Open fixture blocker",
    });
    for (const approval of [
      { kind: "runbook", id: "rb-wait", status: "PENDING" },
      { kind: "runbook", id: "rb-approved", status: "APPROVED" },
      { kind: "fast_track", id: "ft-wait", status: "PENDING" },
      { kind: "fast_track", id: "ft-active", status: "ACTIVE" },
      { kind: "blocker", id: "b-closed", status: "CLOSED" },
      { kind: "release", id: "rel-draft", status: "DRAFT" },
      { kind: "release", id: "rel-verified", status: "VERIFIED" },
      { kind: "release", id: "rel-approved", status: "APPROVED" },
      { kind: "release", id: "rel-completed", status: "COMPLETED" },
      { kind: "release", id: "rel-cancelled", status: "CANCELLED" },
    ] as const)
      seedApproval(ledger, { ...approval, taskId }, fixtureTime);
    const specDir = join(a.path, ".workbench/specs", taskId);
    writeFixtureFile(
      join(specDir, "scope.md"),
      "Fixture specification.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    const frozen = ledger.freezeSpec({ task_id: taskId, locked_test_globs: [] }).spec;
    const changedSpec = join(a.path, frozen.files!.test_spec ?? frozen.files!.scope);
    writeFixtureFile(changedSpec, "Modified outside the frozen lock\n");
    expect(ledger.getSpecState(taskId)).toMatchObject({ drift_detected: true });
    f.registry();
    const server = f.start();

    const { instances } = await f.json<{ instances: Instance[] }>(server, "/api/instances");
    expect(instances).toMatchObject([
      {
        id: "alpha",
        online: true,
        active_task_count: 2,
        kit_version: `${currentVersion}-fixture`,
        unavailable_reason: null,
      },
      { id: "unreadable", online: true, active_task_count: null, unavailable_reason: expect.any(String) },
    ]);
    expect(instances.map(({ id }) => id)).toEqual(["alpha", "unreadable"]);
    expect(JSON.parse(f.read(f.registryPath)).instances.map(({ id }: { id: string }) => id)).toEqual([
      "alpha",
      "unreadable",
    ]);
    const path = `${instancePath("alpha")}/overview`;
    const since = Date.now();
    const cockpit = await f.json<Overview>(server, path);
    expect(cockpit.doctor.scope).toMatch(/configuration|readability/i);
    expect(Date.parse(cockpit.doctor.checked_at)).toBeGreaterThanOrEqual(since);
    expect(Date.parse(cockpit.doctor.checked_at)).toBeLessThanOrEqual(Date.now());
    expect(cockpit.active_tasks.map(({ task_id, status }) => [task_id, status]).sort()).toEqual([
      ["active-handoff", "HANDED_OFF"],
      [taskId, "OPEN"],
    ]);
    expect(cockpit.archived_tasks.map(({ task_id, status }) => [task_id, status]).sort()).toEqual([
      ["archived-cancelled", "CANCELLED"],
      ["archived-closed", "CLOSED"],
    ]);
    const attention = cockpit.attention
      .map(({ kind, id, task_id, status }) => [kind, id, task_id, status])
      .sort();
    expect(attention).toEqual([
      ["blocker", "b-open", taskId, "OPEN"],
      ["fast_track", "ft-wait", taskId, "PENDING"],
      ["release", "rel-approved", null, "APPROVED"],
      ["release", "rel-draft", null, "DRAFT"],
      ["release", "rel-verified", null, "VERIFIED"],
      ["runbook", "rb-wait", taskId, "PENDING"],
      ["spec_drift", `${taskId}:${frozen.freeze_seq}`, taskId, "DRIFTED"],
    ]);
    const detail = await f.json<TaskDetail>(server, taskPath("alpha", taskId));
    expectStageContract(detail.stages);
    for (const row of cockpit.active_tasks) expectStageContract(row.stages);
    expect(cockpit.active_tasks.find(({ task_id }) => task_id === taskId)?.stages).toEqual(detail.stages);
    expect(detail.spec).toMatchObject(ledger.getSpecState(taskId));
    expect(detail.readiness!.attachments).toEqual([]);
    expect(detail.readiness!.missing).toEqual(
      expect.arrayContaining([expect.stringMatching(/no attached/i)]),
    );
    expect(detail.stages.find(({ id }) => id === "spec")).toMatchObject({
      state: "fail",
      missing: [expect.stringMatching(/drift/i)],
    });

    ledger.db.query("UPDATE tasks SET closed_at=? WHERE task_id='archived-cancelled'").run("2000-01-01");
    expect(prune(ledger, { beforeDays: 1, apply: true }).deleted).toEqual(["archived-cancelled"]);
    expect((await f.json<Overview>(server, path)).archived_tasks.map(({ task_id }) => task_id)).toEqual([
      "archived-closed",
    ]);
    expect((await f.exchange(server, taskPath("alpha", "archived-cancelled"))).status).toBe(404);
    expect(existsSync(f.calls)).toBe(false);
  } finally {
    await f.close();
  }
});

test("H05 / T02 binds live gates to every repository, branch, SHA, and freeze and never executes Git filters", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const ledger = a.ledger!;
    const taskId = "multi-repo-task";
    installProjectionSkills(a.path);

    const checkScript = join(a.path, ".workbench/fixture-check");
    writeFixtureFile(checkScript, `#!/bin/sh\nprintf action >> "${f.calls}"\nexit 42\n`);
    chmodSync(checkScript, 0o755);
    writeFixtureFile(
      join(a.path, ".workbench/workbench.yaml"),
      stringify({
        name: "alpha",
        repos: ["app", "api"],
        extensions: {
          verification: { environment: "isolated", stages: ["check"] },
          review: { required_roles: { targeted: ["quality"] } },
          stages: { check: { action: "check" } },
          actions: {
            check: { purpose: "verify", cwd: ".workbench", argv: [checkScript], inputs: ["fixture-check"] },
          },
        },
      }),
    );
    const git = (dir: string, ...args: string[]) => {
      const command = Bun.spawnSync([developerGit || "/usr/bin/git", "-C", dir, ...args], { env: f.env });
      expect(command.exitCode, command.stderr.toString()).toBe(0);
      return command.stdout.toString().trim();
    };
    const prepare = (repo: string) => {
      const dir = join(a.path, repo);
      mkdirSync(dir);
      git(dir, "init", "-b", "feature");
      git(dir, "config", "user.name", "Fixture");
      git(dir, "config", "user.email", "fixture@example.invalid");
      writeFixtureFile(join(dir, "contract.test"), "Locked test\n");
      git(dir, "add", "--", "contract.test");
      git(dir, "commit", "-m", "Base");
      const base = git(dir, "rev-parse", "HEAD");
      writeFixtureFile(join(dir, "product.txt"), "Candidate\n");
      git(dir, "add", "--", "product.txt");
      git(dir, "commit", "-m", "Candidate");
      return { repo, dir, base, head: git(dir, "rev-parse", "HEAD"), branch: "feature" };
    };
    const app = prepare("app");
    const api = prepare("api");
    const alternate = { ...app, branch: "alternate", dir: join(a.path, "app-alt") };
    git(app.dir, "worktree", "add", "-b", alternate.branch, alternate.dir);
    ledger.openTask({
      task_id: taskId,
      workflow_version: "0.5",
      title: "Two repositories and three bindings",
      endpoint: "pr",
      depth: "targeted",
    });
    const mounts = [app, alternate, api];
    for (const mount of mounts) {
      ledger.attachRepo({
        task_id: taskId,
        repo: mount.repo,
        branch: mount.branch,
        base_sha: mount.base,
        head_sha: mount.head,
        worktree: mount.dir,
      });
    }
    const specDir = join(a.path, ".workbench/specs", taskId);
    const scope = join(specDir, "scope.md");
    writeFixtureFile(scope, "Fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n");
    const report = join(a.path, ".workbench/runs", taskId, "review.md");
    writeFixtureFile(report, "Reviewed fixture range.\n");
    const freeze = () =>
      ledger.freezeSpec({ task_id: taskId, locked_test_globs: ["contract.test"] }).spec.freeze_seq!;
    const verify = (mount: typeof app, freezeSeq: number, status: "pass" | "fail", sha = mount.head) => {
      const settings = resolveInstance(a.path);
      const policy = verificationPolicy(a.path, mount.repo, sha, settings, "isolated", mount.dir);
      ledger.recordEvidence({
        task_id: taskId,
        repo: mount.repo,
        branch: mount.branch,
        sha,
        kind: "verify",
        source: "tool",
        actor: "tool",
        status,
        summary: "Fixture verification",
        meta: {
          mode: "all",
          review_task_id: taskId,
          freeze_seq: freezeSeq,
          environment: "isolated",
          policy_sha256: policy,
          stages: [{ stage: "check", exit_code: status === "pass" ? 0 : 1 }],
        },
      });
    };
    const ship = (mount: typeof app) =>
      ledger.recordEvidence({
        task_id: taskId,
        repo: mount.repo,
        branch: mount.branch,
        sha: mount.head,
        kind: "pr",
        source: "tool",
        actor: "tool",
        status: "pass",
        summary: "Fixture remote receipt",
        meta: {
          state: "MERGED",
          base_branch: "main",
          target_oid: mount.head,
          pr_head_oid: mount.head,
          pr_url: "https://example.invalid/pr/1",
        },
      });
    f.registry();
    const server = f.start();
    const url = taskPath("alpha", taskId);
    const stage = (detail: TaskDetail, id: StageId) => detail.stages.find((entry) => entry.id === id)!;
    const unfrozen = await f.json<TaskDetail>(server, url);
    expectStageContract(unfrozen.stages);
    expect(stage(unfrozen, "spec").state).toBe("unfrozen");

    const previous = freeze();
    verify(alternate, previous, "pass");
    ship(alternate);
    ledger.amendSpec({ task_id: taskId, scope: "requirement", reason: "Changed fixture scope" });
    writeFixtureFile(scope, "Updated fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n");
    const current = freeze();
    expect(current).toBeGreaterThan(previous);
    recordReview(ledger, taskId, {
      repo: app.repo,
      branch: app.branch,
      base: app.base,
      head: app.head,
      role: "quality",
      status: "pass",
      summary: "Fixture native review",
      report,
      "session-id": reviewSession("fixture-review"),
    });
    verify(app, current, "pass");
    ship(app);
    verify(alternate, current, "pass", alternate.base);
    verify(api, current, "fail");
    const detail = await activeDetail(f, server, "alpha", taskId);
    expect(detail.stages.map(({ id, state }) => [id, state])).toEqual([
      ["spec", "pass"],
      ["review", "insufficient"],
      ["verify", "fail"],
      ["ship", "insufficient"],
    ]);
    expect(Object.keys(detail.spec!.locked_test_files).sort()).toEqual([
      "api/contract.test",
      "app/contract.test",
    ]);
    expect(detail.spec).toMatchObject({ state: "FROZEN", freeze_seq: current, drift_detected: false });
    for (const gate of detail.stages) {
      expect(gate.attachments).toHaveLength(mounts.length);
      for (const mount of mounts) {
        expect(gate.attachments).toContainEqual({
          repo: mount.repo,
          branch: mount.branch,
          head_sha: mount.head,
          freeze_seq: current,
          state: expect.any(String),
          missing: expect.any(Array),
        });
      }
    }
    for (const mount of mounts) {
      const actual = detail.readiness!.attachments.find(
        ({ repo, branch }) => repo === mount.repo && branch === mount.branch,
      );
      const expected = checkReadiness(
        ledger,
        {
          task_id: taskId,
          repo: mount.repo,
          branch: mount.branch,
          head_sha: mount.head,
          checkoutDir: mount.dir,
          checkEndpoint: true,
          requireDeploymentCi: false,
        },
        false,
      );
      expect(actual).toMatchObject({
        repo: mount.repo,
        branch: mount.branch,
        head_sha: mount.head,
        freeze_seq: current,
        reason: null,
        result: { ...expected, required_review_roles: expected.required_review_roles ?? null },
      });
    }
    expect(
      stage(detail, "ship").attachments.find(({ repo, branch }) => repo === "app" && branch === "feature"),
    ).toMatchObject({ state: "pass" });
    expect(stage(detail, "ship").attachments.find(({ branch }) => branch === "alternate")).toMatchObject({
      state: "insufficient",
      missing: [expect.stringMatching(/receipt|delivery evidence/i)],
    });
    expect(stage(detail, "verify").attachments.find(({ branch }) => branch === "alternate")).toMatchObject({
      state: "insufficient",
    });
    expect(detail.reviews.find(({ repo, branch }) => repo === "app" && branch === "feature")).toMatchObject({
      required: ["quality"],
      recorded: ["quality"],
      result: [expect.objectContaining({ role: "quality", status: "pass" })],
    });
    expect(detail.verification).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          repo: "app",
          branch: "alternate",
          head_sha: alternate.head,
          freeze_seq: previous,
          status: "pass",
        }),
        expect.objectContaining({
          repo: "app",
          branch: "alternate",
          head_sha: alternate.base,
          freeze_seq: current,
          status: "pass",
        }),
        expect.objectContaining({ repo: "api", head_sha: api.head, freeze_seq: current, status: "fail" }),
      ]),
    );
    expect(detail.delivery).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ repo: "app", branch: "alternate", freeze_seq: previous, status: "pass" }),
        expect.objectContaining({ repo: "app", branch: "feature", freeze_seq: current, status: "pass" }),
      ]),
    );
    expect(stage(detail, "verify").attachments.find(({ repo }) => repo === "api")).toMatchObject({
      state: "fail",
    });
    expect(detail.readiness!.state).toBe("fail");
    for (const { repo, branch, result } of detail.readiness!.attachments) {
      for (const gap of result!.missing) {
        expect(detail.readiness!.missing).toContain(`${repo}:${branch} · ${gap}`);
      }
    }
    expect(ledger.verify(taskId).ok).toBe(true);
    expect(existsSync(f.calls)).toBe(false);

    // A repository-local clean filter would otherwise execute during the locked-test Git read.
    git(app.dir, "config", "filter.fixture.clean", checkScript);
    git(app.dir, "config", "filter.fixture.required", "true");
    writeFixtureFile(join(app.dir, ".gitattributes"), "contract.test filter=fixture\n");
    const config = readFileSync(join(app.dir, ".git/config"));
    const index = readFileSync(join(app.dir, ".git/index"));
    const denied = await f.json<TaskDetail>(server, url);
    expectStageContract(denied.stages);
    expect(denied.readiness!.attachments.find(({ repo }) => repo === "app")).toMatchObject({
      state: "insufficient",
      result: null,
      reason: expect.stringMatching(/external|safely/i),
    });
    expect(existsSync(f.calls)).toBe(false);
    expect(readFileSync(join(app.dir, ".git/config"))).toEqual(config);
    expect(readFileSync(join(app.dir, ".git/index"))).toEqual(index);
  } finally {
    await f.close();
  }
}, 45_000);
