import { existsSync } from "node:fs";
import { parse, stringify } from "yaml";
import { join } from "node:path";
import { verify } from "../../src/ledger/base/chain-check";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { nextReviewFloors } from "../../src/ledger/spec/spec-state";
import { Ledger } from "../../src/ledger/store";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import type { CodexHookInput } from "../../src/hook-protocol/hook-io";
import type { Sandbox } from "../helpers/sandbox";

export const lockTask = "lock-fixture";
export const lockedPath = "app/tests/case-000.txt";
export const runsPath = ".workbench/runs/fixture/output.txt";

export function shellInput(s: Sandbox, command: string, cwd = s.work): CodexHookInput {
  return { hook_event_name: "PreToolUse", cwd, tool_name: "exec_command", tool_input: { command } };
}

export function prepareRepo(s: Sandbox, count: number) {
  const configPath = ".workbench/workbench.yaml";
  const existing = existsSync(join(s.work, configPath)) ? parse(s.read(configPath)) : {};
  s.privateFile(
    configPath,
    stringify({
      name: "Fixture",
      ...existing,
      repos: ["app"],
      ledger: { ...existing.ledger, enabled: true },
    }),
  );
  s.privateFile(runsPath, "original");
  const repo = join(s.work, "app");
  for (let i = 0; i < count; i++)
    s.privateFile("app/tests/case-" + String(i).padStart(3, "0") + ".txt", "original");
  s.git(repo, "init", "-b", "fixture");
  s.git(repo, "add", "tests");
  s.git(
    repo,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-m",
    "Fixture",
  );
  return repo;
}

export function openFrozen(
  s: Sandbox,
  ledger: Ledger,
  task = lockTask,
  branch = "fixture",
  globs = ["tests/*.txt"],
  worktree: string | null = join(s.work, "app"),
) {
  const head = s.git(join(s.work, "app"), "rev-parse", "HEAD").trim();
  ledger.openTask({
    task_id: task,
    title: task,
    workflow_version: "0.4",
    endpoint: "local",
    depth: "full",
    repo: "app",
    branch,
    worktree,
    head_sha: head,
    base_sha: head,
  });
  for (const name of ["ssot", "tech-spec", "test-spec"])
    s.privateFile(
      ".workbench/specs/" + task + "/" + name + ".md",
      "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
  confirmSpecFromPrompt(ledger, task, "fixture");
  return ledger.freezeSpec({ task_id: task, locked_test_globs: globs });
}

/** Build the actual event history and Git-indexed test hashes outside the timing window.
 * Third-layer callers may initialize their installed candidate before calling this helper.
 */
export function prepareLockLoad(s: Sandbox) {
  prepareRepo(s, 300);
  const ledger = new Ledger(s.work);
  try {
    openFrozen(s, ledger);
    const amend = ledger.amendSpec({
      task_id: lockTask,
      scope: "tech_spec",
      reason: "fixture revision",
    }).event;
    const freeze = ledger.freezeSpec({ task_id: lockTask });
    const amendedPayload = JSON.parse(amend.payload_json);
    const frozenPayload = JSON.parse(freeze.event.payload_json);
    let floors = freeze.spec.review_floor_seq!;
    // Reuse the real, fully validated snapshot while advancing review watermarks exactly
    // as each tech_spec amendment/refreeze would. All entries use the ledger writer.
    withImmediateTx(ledger.db, () => {
      for (let round = 2; round < 50; round++) {
        const amendment = appendEventInTx(ledger.db, {
          task_id: lockTask,
          actor: amend.actor,
          event_type: amend.event_type,
          payload: amendedPayload,
        });
        floors = nextReviewFloors(floors, ["tech_spec"], amendment.seq + 1);
        appendEventInTx(ledger.db, {
          task_id: lockTask,
          actor: freeze.event.actor,
          event_type: freeze.event.event_type,
          payload: { ...frozenPayload, review_floor_seq: floors },
        });
      }
    });
    const state = ledger.getSpecState(lockTask);
    const chain = verify(ledger, lockTask);
    if (
      !chain.ok ||
      state.state !== "FROZEN" ||
      state.drifted_locked_tests.length !== 0 ||
      JSON.stringify(state.review_floor_seq) !== JSON.stringify(floors)
    )
      throw new Error("Invalid lock history fixture");
    return {
      rounds: ledger.db
        .query<{ count: number }, [string]>(
          "SELECT count(*) AS count FROM events WHERE task_id=? AND event_type='SPEC_FROZEN'",
        )
        .get(lockTask)!.count,
      files: Object.keys(state.locked_test_files).length,
    };
  } finally {
    ledger.closeDb();
  }
}
