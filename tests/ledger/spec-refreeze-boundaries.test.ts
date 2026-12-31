import { expect, spyOn, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleLedgerHook } from "../../src/hooks/ledger-hook";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { bindingRoles } from "../../src/ledger/spec/review-floors";
import { historicalReviewBindings } from "../../src/ledger/spec/spec-state";
import { readPending } from "../../src/rex/pending";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");
const session = "fixture-operator";
const id = "refreeze-boundary";
const originalDir = ".workbench/specs/" + id;
const targetDir = ".workbench/specs/revised-boundary";
const ssot = "Preserve the fixture behavior.\n\n## Assumptions & Missing Inputs\n- NONE\n";
const revised = ssot.replace("Preserve", "Update");
const reason = "Fixture revision approved";

function putFull(dir: string, text: string) {
  mkdirSync(join(f.root, dir), { recursive: true });
  for (const [name, body] of [
    ["ssot.md", text],
    ["tech-spec.md", "Fixture design\n"],
    ["test-spec.md", "Fixture acceptance\n"],
  ])
    writeFileSync(join(f.root, dir, name), body);
}

function prompt(task = id) {
  return handleLedgerHook(f.root, {
    hook_event_name: "UserPromptSubmit",
    session_id: session,
    cwd: f.root,
    prompt: "确认规格 " + task,
  }).userPromptContext;
}

function pending(task = id) {
  return readPending(f.root, session).pending.find((item) => item.kind === "spec" && item.id === task);
}

function confirmations(task = id) {
  return f.ledger.getTaskEvents(task).filter((event) => event.event_type === "SPEC_CONFIRMED");
}

function cli(...args: string[]) {
  const result = f.cli("ledger", args);
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}

test.each(["requirement", "invariant"] as const)(
  "a %s revision of three frozen documents still requires confirmation after retargeting",
  (scope) => {
    f.ledger.openTask({ task_id: id, title: id, endpoint: "local", depth: "full" });
    putFull(originalDir, ssot);
    prompt();
    expect(confirmations()).toHaveLength(1);
    const first = f.ledger.freezeSpec({ task_id: id }).spec;
    putFull(targetDir, revised);
    f.ledger.amendSpec({ task_id: id, scope, reason, spec_dir: targetDir });
    cli("retarget", id, "--endpoint", "local", "--depth", "targeted", "--reason", reason);
    expect(f.ledger.getTask(id)?.verification_depth).toBe("targeted");
    const before = f.ledger.getTaskEvents(id);
    for (const args of [[], ["--spec-dir", originalDir], ["--spec-dir", targetDir]]) {
      const result = f.cli("ledger", ["freeze", id, ...args]);
      expect(result.exitCode).not.toBe(0);
      expect(f.ledger.getTaskEvents(id)).toEqual(before);
      expect(f.ledger.getSpecState(id).freeze_seq).toBe(first.freeze_seq);
    }
    expect(pending()).toBeDefined();
    prompt();
    expect(confirmations()).toHaveLength(2);
    const receipt = confirmations().at(-1)!;
    expect(receipt.seq).toBeGreaterThan(before.find((event) => event.event_type === "SPEC_AMENDED")!.seq);
    expect(JSON.parse(receipt.payload_json)).toMatchObject({
      spec_dir: targetDir,
      doc_path: targetDir + "/ssot.md",
    });
    const frozen = cli("freeze", id).spec;
    expect(frozen.state).toBe("FROZEN");
    expect(frozen.spec_dir).toBe(targetDir);
    expect(frozen.freeze_seq).toBeGreaterThan(receipt.seq);
    expect(frozen.ssot_confirmed_sha256).toBe(JSON.parse(receipt.payload_json).doc_sha256);
    expect(Object.keys(frozen.files).sort()).toEqual(["ssot", "tech_spec", "test_spec"]);
    expect(pending()).toBeUndefined();
  },
);

function putScope() {
  const dir = join(f.root, ".workbench/specs/task");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "scope.md"), ssot);
}

test("a genuinely lightweight revision preserves its single-document confirmation policy", () => {
  putScope();
  f.ledger.freezeSpec({ task_id: "task" });
  f.ledger.amendSpec({ task_id: "task", scope: "requirement", reason });
  expect(pending("task")).toBeUndefined();
  const before = f.ledger.getTaskEvents("task");
  expect(prompt("task")).toContain("未生效");
  expect(f.ledger.getTaskEvents("task")).toEqual(before);
  const frozen = f.ledger.freezeSpec({ task_id: "task" }).spec;
  expect(frozen.state).toBe("FROZEN");
  expect(Object.keys(frozen.files!)).toEqual(["scope"]);
  expect(confirmations("task")).toEqual([]);
});

test("a first freeze and locked refreeze each replay the binding history once before writing", () => {
  putScope();
  for (const _ of [0, 1]) {
    const query = spyOn(f.ledger.db, "query");
    try {
      const frozen = f.ledger.freezeSpec({ task_id: "task", locked_test_globs: ["code.txt"] });
      const calls = query.mock.calls.map(([sql]) => sql);
      const append = calls.findIndex((sql) => sql.includes("INSERT INTO events"));
      expect(append).toBeGreaterThan(0);
      const replay = (sql: string) =>
        sql.includes("SELECT id, seq, event_type, payload_json, repo, branch") &&
        sql.includes("'REPO_ATTACHED', 'REPO_DETACHED'");
      expect(calls.slice(0, append).filter(replay)).toHaveLength(1);
      // Published memory and the returned state must read the new boundary.
      expect(calls.slice(append + 1).filter(replay).length).toBeGreaterThan(0);
      expect(frozen.spec.freeze_seq).toBe(frozen.event.seq);
      expect(frozen.spec.locked_test_files["service/code.txt"]).toBeDefined();
    } finally {
      query.mockRestore();
    }
  }
});

test.each([false, true])(
  "a detached repository alias preserves the sibling binding on replay (historical event: %s)",
  (historical) => {
    const sibling = join(f.root, "sibling");
    const clone = Bun.spawnSync(["git", "clone", "--local", f.repo, sibling]);
    expect(clone.exitCode, clone.stderr.toString()).toBe(0);
    f.ledger.attachRepo({ task_id: "task", repo: "sibling", branch: "feature", base_sha: f.head });
    putScope();
    const first = f.ledger.freezeSpec({ task_id: "task" }).event.seq;
    f.ledger.amendSpec({ task_id: "task", scope: "requirement", reason, repos: ["service"] });
    const revised = f.ledger.freezeSpec({ task_id: "task" }).event.seq;
    expect(revised).toBeGreaterThan(first);
    const alias = join(f.root, "service-link");
    symlinkSync(f.repo, alias);
    if (historical) {
      // Isolated historical fixture: the old writer persisted the input alias.
      withImmediateTx(f.ledger.db, () => {
        f.ledger.db.query("DELETE FROM task_repos WHERE task_id=? AND repo=?").run("task", "service");
        appendEventInTx(f.ledger.db, {
          task_id: "task",
          event_type: "REPO_DETACHED",
          repo: "service-link",
          branch: "feature",
          actor: "agent",
          payload: { reason: "", prev_head_sha: f.head, worktree: f.repo },
        });
      });
    } else {
      const detached = cli("detach", "task", "--repo", "service-link", "--branch", "feature");
      expect(detached.repo).toBe("service");
    }
    const current = f.ledger.freezeSpec({ task_id: "task" }).spec;
    // Existing alias history remains readable while that historical alias exists.
    if (!historical) rmSync(alias);
    const reopened = new Ledger(f.root);
    try {
      const spec = reopened.getSpecState("task");
      expect(spec.review_floor_seq).toEqual({
        business: first,
        quality: first,
        comments: first,
        simplify: first,
      });
      expect(spec.freeze_seq).toBe(current.freeze_seq);
      const binding = historicalReviewBindings(reopened, "task").get(current.freeze_seq!);
      expect(binding).toBeDefined();
      expect(bindingRoles(binding!, "sibling")).toEqual(spec.review_floor_seq);
      expect(reopened.getTaskRepos("task").map((attachment) => attachment.repo)).toEqual(["sibling"]);
    } finally {
      reopened.closeDb();
    }
    writeFileSync(join(sibling, "candidate.txt"), "Changed sibling fixture\n");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", "-C", sibling, ...args]);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      return result.stdout.toString().trim();
    };
    git("add", "candidate.txt");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Candidate");
    const report = join(f.root, "review.md");
    writeFileSync(report, "Reviewed sibling candidate.\n");
    const review = cli(
      "review-record",
      "task",
      "--repo",
      "sibling",
      "--branch",
      "feature",
      "--role",
      "quality",
      "--base",
      f.head,
      "--head",
      git("rev-parse", "HEAD"),
      "--status",
      "pass",
      "--report",
      report,
      "--summary",
      "Sibling review",
    );
    expect(JSON.parse(review.payload_json).meta.review_floor_seq).toBe(first);
  },
);
