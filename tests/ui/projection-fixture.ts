import { currentVersion } from "../helpers/current-version";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { recordReview } from "../../src/ledger/review/review-record";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import type { Overview, Stage, TaskDetail } from "../../ui/src/contracts";
import type { Sandbox } from "../helpers/sandbox";
import { developerGit } from "../helpers/git-tool";
import { type httpFixture, instancePath, taskPath, writeFixtureFile } from "./http-fixture";
import { reviewSession } from "../helpers/review-session";

const stageIds = ["spec", "review", "verify", "ship"] as const;
const instanceId = "gates";
const branch = "feature";

/** Check the ordered stage contract on either successful HTTP response. */
export function expectStageContract(stages: Stage[]) {
  expect(stages.map(({ id }) => id)).toEqual([...stageIds]);
  for (const { state, missing, attachments } of stages) {
    expect(["unfrozen", "in_progress", "pass", "fail", "insufficient"]).toContain(state);
    expect(missing).toEqual(expect.any(Array));
    expect(attachments).toEqual(expect.any(Array));
  }
}

/** Read the same active task through both public endpoints without modifying its binding. */
export async function activeDetail(
  f: ReturnType<typeof httpFixture>,
  server: ReturnType<ReturnType<typeof httpFixture>["start"]>,
  instance: string,
  id: string,
) {
  const detail = await f.json<TaskDetail>(server, taskPath(instance, id));
  const overview = await f.json<Overview>(server, `${instancePath(instance)}/overview`);
  for (const row of overview.active_tasks) expectStageContract(row.stages);
  expectStageContract(detail.stages);
  const active = overview.active_tasks.find(({ task_id }) => task_id === id);
  expect(active?.stages).toEqual(detail.stages);
  expect(active?.readiness).toEqual(detail.readiness!);
  return detail;
}

/** Provide the core skills required by instance resolution without a full installation. */
export function installProjectionSkills(root: string) {
  const core = join(import.meta.dir, "../../core/.agents/skills");
  const managedFiles: Record<string, string> = {};
  for (const entry of readdirSync(core, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(".agents/skills", entry.name, "SKILL.md");
    const bytes = readFileSync(join(core, entry.name, "SKILL.md"));
    writeFixtureFile(join(root, path), bytes);
    managedFiles[path] = createHash("sha256").update(bytes).digest("hex");
  }
  writeFixtureFile(
    join(root, ".workbench/kit-lock.json"),
    JSON.stringify({
      kit_version: `${currentVersion}-fixture`,
      managed_files: managedFiles,
    }),
  );
}

/** Set up disposable checkouts and a local bare remote for exact push receipts. */
export function projectionFixture(f: ReturnType<typeof httpFixture>, id = instanceId) {
  const workspace = f.workspace(id);
  const ledger = workspace.ledger!;
  installProjectionSkills(workspace.path);
  const dir = join(workspace.path, "app");
  const bare = join(f.root, id + "-origin.git");
  const lockContents = "Fixture locked test\n";
  const testFile = join(dir, "contract.test");
  const { PATH, ...env }: Sandbox["env"] = f.env;
  const gitEnv = { ...env, PATH: PATH.split(":").slice(1).join(":") };
  const git = (cwd: string, ...args: string[]) => {
    const result = Bun.spawnSync([developerGit || "/usr/bin/git", "-C", cwd, ...args], { env: gitEnv });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString().trim();
  };
  mkdirSync(dir);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Fixture");
  git(dir, "config", "user.email", "fixture@example.invalid");
  writeFixtureFile(testFile, lockContents);
  git(dir, "add", "--", "contract.test");
  git(dir, "commit", "-m", "Base");
  const base = git(dir, "rev-parse", "HEAD");
  git(f.root, "init", "--bare", "-b", "main", bare);
  git(dir, "remote", "add", "origin", bare);
  git(dir, "push", "origin", "main");
  git(dir, "switch", "-c", branch);
  writeFixtureFile(join(dir, "product.txt"), "Candidate\n");
  git(dir, "add", "--", "product.txt");
  git(dir, "commit", "-m", "Candidate");
  const head = git(dir, "rev-parse", "HEAD");
  const app = { repo: "app", branch, dir, base, head };
  writeFixtureFile(
    join(workspace.path, ".workbench/workbench.yaml"),
    stringify({
      name: id,
      repos: ["app", "api"],
      ledger: { enabled: true },
      extensions: {
        delivery: { endpoint: "push", stages: ["ship"] },
        verification: { environment: "isolated", stages: ["check"] },
        review: { required_roles: { targeted: ["quality"] } },
        stages: { check: { action: "check" } },
        actions: {
          check: { purpose: "verify", cwd: ".", argv: ["true"], inputs: ["contract.test"] },
        },
      },
    }),
  );
  const attach = (task_id: string, mount = app) =>
    ledger.attachRepo({
      task_id,
      repo: mount.repo,
      branch: mount.branch,
      head_sha: mount.head,
      base_sha: mount.base,
      worktree: mount.dir,
    });
  const open = (task_id: string) => {
    ledger.openTask({ task_id, title: task_id, endpoint: "push", depth: "targeted" });
    attach(task_id);
  };
  const freeze = (task_id: string, locked_test_globs = ["contract.test"]) => {
    writeFixtureFile(
      join(workspace.path, ".workbench/specs", task_id, "scope.md"),
      "Fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    return ledger.freezeSpec({ task_id, locked_test_globs }).spec.freeze_seq!;
  };
  const evidence = (task_id: string, freeze_seq: number, mount = app) => {
    const { repo, branch, base, head, dir } = mount;
    const report = join(workspace.path, ".workbench/runs", task_id, mount.repo + "-review.md");
    writeFixtureFile(report, "Reviewed fixture candidate.\n");
    recordReview(ledger, task_id, {
      repo,
      branch,
      base,
      head,
      role: "quality",
      status: "pass",
      summary: "Fixture review",
      report,
      "session-id": reviewSession("fixture-review"),
    });
    ledger.recordEvidence({
      task_id,
      repo,
      branch,
      sha: head,
      kind: "verify",
      source: "tool",
      actor: "tool",
      status: "pass",
      summary: "Fixture verification",
      meta: {
        mode: "all",
        review_task_id: task_id,
        freeze_seq,
        environment: "isolated",
        policy_sha256: verificationPolicy(
          workspace.path,
          repo,
          head,
          resolveInstance(workspace.path),
          "isolated",
          dir,
        ),
        stages: [{ stage: "check", exit_code: 0 }],
      },
    });
  };
  const call = (...args: string[]) =>
    Bun.spawnSync([process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), ...args], {
      cwd: workspace.path,
      env: gitEnv,
    });
  const cli = (...args: string[]) => {
    const result = call("ledger", ...args);
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  };
  const sync = (id: string) => {
    git(dir, "push", "origin", branch);
    cli("push-sync", id, "--repo", app.repo, "--branch", branch);
  };
  const bind = (freeze_seq: number | null) => ({ repo: app.repo, branch, head_sha: head, freeze_seq });
  const clone = () => {
    const target = join(workspace.path, "api");
    git(workspace.path, "clone", "--branch", branch, dir, target);
    expect(git(target, "rev-parse", "HEAD")).toBe(head);
    return { ...app, dir: target, repo: "api" };
  };

  return {
    workspace,
    ledger,
    app,
    attach,
    bind,
    clone,
    cli,
    call,
    evidence,
    freeze,
    git,
    lockContents,
    open,
    sync,
    testFile,
    start() {
      f.registry();
      const server = f.start();
      return {
        active: (taskId: string) => activeDetail(f, server, id, taskId),
        detail: async (taskId: string) => {
          const detail = await f.json<TaskDetail>(server, taskPath(id, taskId));
          expectStageContract(detail.stages);
          return detail;
        },
        overview: () => f.json<Overview>(server, `${instancePath(id)}/overview`),
      };
    },
  };
}
