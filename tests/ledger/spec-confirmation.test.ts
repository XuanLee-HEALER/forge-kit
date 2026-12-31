import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkSpecAndTestLocks } from "../../src/guard/spec-lock";
import { loadWorkbenchConfig } from "../../src/workbench/config";
import { handleLedgerHook } from "../../src/hooks/ledger-hook";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");
const id = "confirmation-fixture";
const session = "fixture-operator";
const ssot = "# Requirements\n\nKeep the supported behavior.\n\n## Assumptions & Missing Inputs\n- NONE\n";
const phrase = "确认规格 " + id;

function open() {
  return f.ledger.openTask({ task_id: id, title: id, endpoint: "local", depth: "full" });
}

function put(taskId: string, name: string, bytes: string) {
  const dir = join(f.root, ".workbench/specs", taskId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), bytes);
}

function writeDerived(taskId: string) {
  put(taskId, "tech-spec.md", "# Technical design\nUse the existing interface.\n");
  put(taskId, "test-spec.md", "# Tests\nVerify the public behavior.\n");
}

function hook(prompt: string, agent: { agent_id?: string; agent_type?: string } = {}) {
  return handleLedgerHook(f.root, {
    hook_event_name: "UserPromptSubmit",
    session_id: session,
    cwd: f.repo,
    prompt,
    ...agent,
  }).userPromptContext;
}

function confirmEvents() {
  return f.ledger.getTaskEvents(id).filter((event) => event.event_type === "SPEC_CONFIRMED");
}

function rejectedFreeze() {
  const before = f.ledger.getTaskEvents(id);
  const result = f.cli("ledger", ["freeze", id]);
  expect(result.exitCode, result.stdout.toString()).toBe(1);
  expect(result.stderr.toString()).toContain(phrase);
  expect(f.ledger.getTaskEvents(id)).toEqual(before);
}

test("initial full freeze requires a human confirmation of the selected SSOT bytes", () => {
  expect(JSON.parse(open().event.payload_json).spec_confirm_gate).toBe(true);
  put(id, "ssot.md", ssot);
  writeDerived(id);
  rejectedFreeze();
  expect(f.ledger.getSpecState(id)).toMatchObject({
    ssot_confirmed: false,
    ssot_confirmed_seq: null,
    ssot_confirmed_sha256: null,
  });

  const first = confirmSpecFromPrompt(f.ledger, id, session);
  const changed = ssot.replace("Keep the supported behavior.", "Changed requirements.");
  put(id, "ssot.md", changed);
  rejectedFreeze();
  expect(confirmEvents()).toEqual([first]);

  const second = confirmSpecFromPrompt(f.ledger, id, session);
  expect(second.seq).toBeGreaterThan(first.seq);
  expect(f.ledger.freezeSpec({ task_id: id }).spec).toMatchObject({
    state: "FROZEN",
    ssot_confirmed: true,
    ssot_confirmed_seq: second.seq,
    ssot_confirmed_sha256: createHash("sha256").update(changed).digest("hex"),
  });
});

test("confirmation precedes derived documents and requirement refreeze requires fresh confirmation", () => {
  open();
  f.git("branch", "spec-confirmation");
  f.ledger.attachRepo({ task_id: id, repo: "service", branch: "spec-confirmation", head_sha: f.head });
  put(id, "ssot.md", ssot);
  hook(phrase);
  expect(confirmEvents()).toHaveLength(1);
  writeDerived(id);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");

  const locked = f.ledger.freezeSpec({ task_id: id, locked_test_globs: ["code.txt"] }).spec;
  expect(locked.locked_test_files["service/code.txt"]).toBe(
    createHash("sha256").update("original").digest("hex"),
  );
  f.ledger.amendSpec({ task_id: id, scope: "requirement", reason: "Approved update to the requirements" });
  put(id, "ssot.md", ssot.replace("Keep the supported behavior.", "The amended requirement."));
  rejectedFreeze();
  expect(confirmEvents()).toHaveLength(1);
  hook(phrase);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
  expect(confirmEvents()).toHaveLength(2);
});

test("an identical SSOT in a different spec directory cannot reuse the confirmation", () => {
  open();
  put(id, "ssot.md", ssot);
  confirmSpecFromPrompt(f.ledger, id, session);
  const otherDir = "alternate-spec";
  put(otherDir, "ssot.md", ssot);
  writeDerived(otherDir);
  expect(() => f.ledger.freezeSpec({ task_id: id, spec_dir: `.workbench/specs/${otherDir}` })).toThrow(
    phrase,
  );
  expect(confirmEvents()).toHaveLength(1);
  expect(f.ledger.getSpecState(id).freeze_seq).toBeNull();
});

test("confirmation follows only an in-directory symlink to a nonempty regular file", () => {
  open();
  put(id, "tech-spec.md", ssot);
  const dir = join(f.root, ".workbench/specs", id);
  const path = join(dir, "ssot.md");
  const external = join(f.root, "external.md");
  writeFileSync(external, ssot);
  symlinkSync(external, path);
  expect(hook(phrase)).toMatch(/outside|目录/i);
  rmSync(path);

  mkdirSync(path);
  expect(hook(phrase)).toMatch(/regular file|普通文件/i);
  rmSync(path, { recursive: true });

  put(id, "ssot.md", " \n");
  expect(hook(phrase)).toMatch(/empty|为空/i);
  expect(confirmEvents()).toEqual([]);
  rmSync(path);

  symlinkSync("tech-spec.md", path);
  hook(phrase);
  expect(confirmEvents()).toHaveLength(1);
  expect(JSON.parse(confirmEvents()[0].payload_json).doc_sha256).toBe(
    createHash("sha256").update(ssot).digest("hex"),
  );
});

test("status and task memory report confirmation before a freeze", () => {
  open();
  put(id, "ssot.md", ssot);
  const receipt = confirmSpecFromPrompt(f.ledger, id, session);
  const expected = {
    ssot_confirmed: true,
    ssot_confirmed_seq: receipt.seq,
    ssot_confirmed_sha256: createHash("sha256").update(ssot).digest("hex"),
    freeze_seq: null,
  };
  const status = f.cli("ledger", ["status", "--task", id, "--json"]);
  expect(status.exitCode, status.stderr.toString()).toBe(0);
  expect(JSON.parse(status.stdout.toString()).spec).toMatchObject(expected);
  const memory = f.cli("ledger", ["memory", id, "--json"]);
  expect(memory.exitCode, memory.stderr.toString()).toBe(0);
  expect(JSON.parse(memory.stdout.toString()).spec).toMatchObject(expected);
});

test("an open assumption blocks confirmation and creates no receipt", () => {
  open();
  put(id, "ssot.md", ssot.replace("- NONE", "- OPEN: Verify the support window"));
  expect(hook(phrase)).toContain("Verify the support window");
  expect(confirmEvents()).toEqual([]);
  expect(f.ledger.getSpecState(id).ssot_confirmed).toBe(false);
});

test("subagents are ignored and mixed or multiline root prompts return a single-line hint", () => {
  open();
  put(id, "ssot.md", ssot);
  for (const metadata of [{ agent_id: "fixture-child" }, { agent_type: "implementer" }]) {
    expect(hook(phrase, metadata)).toBeUndefined();
  }
  for (const prompt of [
    `Please ${phrase}`,
    `${phrase} and continue`,
    `\`${phrase}\``,
    `${phrase}\n继续`,
    `\n${phrase}`,
    `${phrase}\r`,
    `${phrase}\u0085`,
    `${phrase}\v`,
    `${phrase}\f`,
    `${phrase}\u2028`,
    `${phrase}\u2029`,
  ]) {
    const hint = hook(prompt);
    expect(hint, JSON.stringify(prompt)).toContain(phrase);
    expect(hint, JSON.stringify(prompt)).toMatch(/单独.*一行|single.line/i);
  }
  expect(confirmEvents()).toEqual([]);
});

test.each(["确认规格", "批准规格", "confirm spec", "approve spec"])(
  "%s records one human receipt",
  (verb) => {
    open();
    put(id, "ssot.md", ssot);
    hook(`${verb} ${id}`);
    const events = confirmEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: "human", session_id: session });
    const sha = createHash("sha256").update(ssot).digest("hex");
    expect(JSON.parse(events[0].payload_json)).toMatchObject({
      spec_dir: `.workbench/specs/${id}`,
      doc_key: "ssot",
      doc_path: `.workbench/specs/${id}/ssot.md`,
      doc_sha256: sha,
    });
    expect(f.ledger.getSpecState(id)).toMatchObject({
      ssot_confirmed: true,
      ssot_confirmed_seq: events[0].seq,
      ssot_confirmed_sha256: sha,
    });
  },
);

test("new targeted and historical full tasks can first freeze without confirmation", () => {
  const targeted = "task";
  put(targeted, "scope.md", ssot);
  expect(f.ledger.freezeSpec({ task_id: targeted }).spec.state).toBe("FROZEN");

  withImmediateTx(f.ledger.db, () => {
    const ts = "2026-11-01T00:00:00.000Z";
    f.ledger.db
      .query(
        "INSERT INTO tasks (task_id,title,status,endpoint,verification_depth,tip_hash,created_at,updated_at) VALUES (?,?,'OPEN','local','full','GENESIS',?,?)",
      )
      .run(id, id, ts, ts);
    appendEventInTx(f.ledger.db, {
      task_id: id,
      event_type: "TASK_OPENED",
      actor: "agent",
      ts,
      payload: {
        title: id,
        endpoint: "local",
        workflow_version: "0.5",
        verification_depth: "full",
        assumptions_gate: true,
        specs_only: true,
      },
    });
  });
  put(id, "ssot.md", ssot);
  writeDerived(id);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
  expect(confirmEvents()).toEqual([]);
});

function promptCli(prompt: string, agent: { agent_id?: string; agent_type?: string } = {}) {
  const result = Bun.spawnSync(
    [process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), "ledger-hook"],
    {
      cwd: f.root,
      env: { ...process.env, FORGE_WORKBENCH_ROOT: f.root },
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: session,
          cwd: f.root,
          prompt,
          ...agent,
        }),
      ),
    },
  );
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

function freezeConfirmed() {
  open();
  put(id, "ssot.md", ssot);
  promptCli(phrase);
  expect(confirmEvents()).toHaveLength(1);
  writeDerived(id);
  return f.ledger.freezeSpec({ task_id: id }).event;
}

function amendRequirement() {
  f.ledger.amendSpec({ task_id: id, scope: "requirement", reason: "Operator approved revised requirements" });
  const revised = ssot.replace("Keep the supported behavior.", "Revised supported behavior.");
  put(id, "ssot.md", revised);
  return revised;
}

function assertLatestConfirmation(bytes: string) {
  const latest = confirmEvents().at(-1)!;
  expect(latest).toMatchObject({ actor: "human", session_id: session });
  const hash = createHash("sha256").update(bytes).digest("hex");
  expect(JSON.parse(latest.payload_json)).toMatchObject({
    doc_path: `.workbench/specs/${id}/ssot.md`,
    doc_sha256: hash,
  });
  const expected = { ssot_confirmed_seq: latest.seq, ssot_confirmed_sha256: hash };
  expect(f.ledger.getSpecState(id)).toMatchObject(expected);
  const memory = f.cli("ledger", ["memory", id, "--json"]);
  expect(memory.exitCode, memory.stderr.toString()).toBe(0);
  expect(JSON.parse(memory.stdout.toString()).spec).toMatchObject(expected);
  return latest;
}

test("English supplemental confirmation before an authorized requirement refreeze", () => {
  const originalFreeze = freezeConfirmed();
  const initial = confirmEvents()[0];
  const revised = amendRequirement();
  rejectedFreeze();
  expect(confirmEvents()).toEqual([initial]);

  promptCli("confirm spec " + id);
  expect(confirmEvents()).toHaveLength(2);
  const supplemental = assertLatestConfirmation(revised);
  const refreeze = f.ledger.freezeSpec({ task_id: id }).event;
  expect(supplemental.seq).toBeGreaterThan(originalFreeze.seq);
  expect(supplemental.seq).toBeLessThan(refreeze.seq);
  expect(confirmEvents()).toEqual([initial, supplemental]);
  expect(f.ledger.getTaskEvents(id).filter((e) => e.event_type === "SPEC_FROZEN")).toEqual([
    originalFreeze,
    refreeze,
  ]);
  expect(promptCli("confirm spec " + id)).toContain("未生效");
  expect(confirmEvents()).toEqual([initial, supplemental]);
});

test("pending requirement refreeze permits repeated confirmation of newly edited SSOT bytes", () => {
  freezeConfirmed();
  const initial = confirmEvents()[0];
  const revised = amendRequirement();
  put(id, "ssot.md", revised.replace("- NONE", "- OPEN: Review the revised scope"));
  expect(promptCli(phrase)).toContain("Review the revised scope");
  expect(confirmEvents()).toEqual([initial]);
  put(id, "ssot.md", revised);
  promptCli(phrase);
  expect(confirmEvents()).toHaveLength(2);
  const second = assertLatestConfirmation(revised);
  const changed = revised.replace("Revised supported behavior.", "Further revised supported behavior.");
  put(id, "ssot.md", changed);
  rejectedFreeze();
  promptCli("confirm spec " + id);
  expect(confirmEvents()).toHaveLength(3);
  const third = assertLatestConfirmation(changed);
  expect(third.seq).toBeGreaterThan(second.seq);
  expect(confirmEvents()).toEqual([initial, second, third]);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
});

test.each(["none", "tech_spec", "test_spec", "addendum"] as const)(
  "a frozen full task with %s instead of a requirement amendment cannot be confirmed again",
  (scope) => {
    freezeConfirmed();
    if (scope !== "none") f.ledger.amendSpec({ task_id: id, scope, reason: "Operator approved amendment" });
    put(id, "ssot.md", ssot.replace("Keep the supported behavior.", "Further changes."));
    const before = confirmEvents();
    expect(promptCli(phrase)).toContain("未生效");
    expect(confirmEvents()).toEqual(before);
  },
);

test.each(["HANDED_OFF", "CLOSED"] as const)(
  "a %s task with a requirement amendment cannot be confirmed again",
  (status) => {
    freezeConfirmed();
    amendRequirement();
    // Model a terminal task projection in the isolated database; approval must reject it
    // independently of the still-pending requirement amendment.
    f.ledger.db.query("UPDATE tasks SET status = ? WHERE task_id = ?").run(status, id);
    const before = confirmEvents();
    expect(promptCli(phrase)).toContain("未生效");
    expect(confirmEvents()).toEqual(before);
  },
);

test("a targeted task cannot acquire a full SSOT confirmation", () => {
  put("task", "scope.md", ssot);
  f.ledger.freezeSpec({ task_id: "task" });
  f.ledger.amendSpec({ task_id: "task", scope: "requirement", reason: "Operator approved targeted changes" });
  put("task", "ssot.md", ssot);
  const before = f.ledger.getTaskEvents("task");
  expect(promptCli("confirm spec task")).toContain("未生效");
  expect(f.ledger.getTaskEvents("task")).toEqual(before);
});

test("the stdin hook validates initial SSOT, single-line prompts and main-session identity", () => {
  open();
  expect(promptCli(phrase)).toContain("未生效");
  expect(confirmEvents()).toEqual([]);
  put(id, "ssot.md", ssot.replace("- NONE", "- OPEN: Missing scope"));
  expect(promptCli(phrase)).toContain("Missing scope");
  expect(confirmEvents()).toEqual([]);
  put(id, "ssot.md", ssot);
  for (const prompt of [`Please ${phrase}`, `${phrase}\nContinue`]) {
    expect(promptCli(prompt)).toContain(phrase);
    expect(confirmEvents()).toEqual([]);
  }
  for (const agent of [{ agent_id: "fixture-child" }, { agent_type: "implementer" }]) {
    promptCli(phrase, agent);
    expect(confirmEvents()).toEqual([]);
  }
  promptCli("confirm spec " + id);
  expect(confirmEvents()).toHaveLength(1);
  const initial = assertLatestConfirmation(ssot);
  writeDerived(id);
  const changed = ssot.replace("Keep the supported behavior.", "Revised before first freeze.");
  put(id, "ssot.md", changed);
  rejectedFreeze();
  expect(confirmEvents()).toEqual([initial]);
  promptCli(phrase);
  expect(confirmEvents()).toHaveLength(2);
  assertLatestConfirmation(changed);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
});

for (const scope of ["requirement", "invariant"] as const) {
  test.each([true, false])(
    `${scope} requires a fresh confirmation even for unchanged SSOT (local: %s)`,
    (local) => {
      freezeConfirmed();
      f.git("branch", "spec-confirmation");
      f.ledger.attachRepo({ task_id: id, repo: "service", branch: "spec-confirmation", head_sha: f.head });
      f.ledger.freezeSpec({ task_id: id, locked_test_globs: ["code.txt"] });
      const initial = confirmEvents()[0];
      const args = ["amend", id, "--scope", scope, "--reason", "Fixture revision"];
      if (local) args.push("--repo", "service");
      const result = f.cli("ledger", args);
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const amendment = f.ledger.getTaskEvents(id).at(-1)!;
      rejectedFreeze();
      expect(confirmEvents()).toEqual([initial]);
      hook(phrase);
      const receipt = assertLatestConfirmation(ssot);
      expect(receipt.seq).toBeGreaterThan(amendment.seq);
      const frozen = f.ledger.freezeSpec({ task_id: id });
      expect(frozen.event.seq).toBeGreaterThan(receipt.seq);
      expect(frozen.spec.hashes?.ssot).toBe(createHash("sha256").update(ssot).digest("hex"));
      expect(frozen.spec.locked_test_files["service/code.txt"]).toBe(
        createHash("sha256").update("original").digest("hex"),
      );
      writeFileSync(join(f.repo, "code.txt"), "unauthorized");
      expect(() => f.ledger.freezeSpec({ task_id: id })).toThrow();
      writeFileSync(join(f.repo, "code.txt"), "original");
      expect(f.ledger.freezeSpec({ task_id: id }).spec.drifted_locked_tests).toEqual([]);
    },
  );
}

for (const scope of ["requirement", "invariant"] as const) {
  test(`${scope} migration binds confirmation to the declared directory`, () => {
    freezeConfirmed();
    f.git("branch", "spec-confirmation");
    f.ledger.attachRepo({ task_id: id, repo: "service", branch: "spec-confirmation", head_sha: f.head });
    f.ledger.freezeSpec({ task_id: id, locked_test_globs: ["code.txt"] });
    const target = "migrated-spec";
    const directory = `.workbench/specs/${target}`;
    put(target, "ssot.md", ssot);
    writeDerived(target);
    put("third-spec", "ssot.md", ssot);
    writeDerived("third-spec");
    const before = f.ledger.getTaskEvents(id);
    const args = ["amend", id, "--scope", scope, "--reason", "Move fixture declaration"];
    if (scope === "requirement") args.push("--repo", "service");
    for (const invalid of ["../outside-spec", ""]) {
      expect(f.cli("ledger", [...args, "--spec-dir", invalid]).exitCode).toBe(1);
      expect(f.ledger.getTaskEvents(id)).toEqual(before);
    }
    const result = f.cli("ledger", [...args, "--spec-dir", directory]);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const amendment = f.ledger.getTaskEvents(id).at(-1)!;
    function refuse(targetDir: string) {
      const snapshot = f.ledger.getTaskEvents(id);
      const previous = f.ledger.getSpecState(id);
      const result = f.cli("ledger", ["freeze", id, "--spec-dir", targetDir]);
      expect(result.exitCode, result.stdout.toString()).toBe(1);
      expect(f.ledger.getTaskEvents(id)).toEqual(snapshot);
      expect(f.ledger.getSpecState(id).freeze_seq).toBe(previous.freeze_seq);
      expect(f.ledger.getSpecState(id).hashes).toEqual(previous.hashes);
    }
    refuse(directory);
    hook(phrase);
    const receipt = confirmEvents().at(-1)!;
    expect(receipt.seq).toBeGreaterThan(amendment.seq);
    expect(receipt).toMatchObject({ actor: "human", session_id: session });
    expect(JSON.parse(receipt.payload_json)).toMatchObject({
      spec_dir: directory,
      doc_path: directory + "/ssot.md",
      doc_sha256: createHash("sha256").update(ssot).digest("hex"),
    });
    refuse(".workbench/specs/third-spec");
    put(target, "ssot.md", ssot + "\nEdited after confirmation.\n");
    refuse(directory);
    put(target, "ssot.md", ssot);
    const frozen = f.ledger.freezeSpec({ task_id: id, spec_dir: directory });
    expect(frozen.spec.spec_dir).toBe(directory);
    expect(frozen.spec.files?.ssot).toBe(directory + "/ssot.md");
    expect(frozen.spec.locked_test_files["service/code.txt"]).toBe(
      createHash("sha256").update("original").digest("hex"),
    );
    const config = loadWorkbenchConfig(f.root);
    function locked(path: string) {
      return checkSpecAndTestLocks(
        f.root,
        {
          hook_event_name: "PreToolUse",
          cwd: f.root,
          tool_name: "exec_command",
          tool_input: { command: "printf changed > " + path },
        },
        config,
      );
    }
    expect(locked(directory + "/ssot.md")).toContain(id);
    expect(locked(`.workbench/specs/${id}/ssot.md`)).toBeNull();
    expect(frozen.spec.hashes?.ssot).toBe(createHash("sha256").update(ssot).digest("hex"));
    expect(frozen.event.seq).toBeGreaterThan(receipt.seq);

    for (const other of ["tech_spec", "test_spec", "addendum"]) {
      const events = f.ledger.getTaskEvents(id);
      expect(
        f.cli("ledger", [
          "amend",
          id,
          "--scope",
          other,
          "--reason",
          "Fixture",
          "--spec-dir",
          ".workbench/specs/third-spec",
        ]).exitCode,
      ).toBe(1);
      expect(f.ledger.getTaskEvents(id)).toEqual(events);
    }
    expect(f.cli("ledger", args).exitCode).toBe(0);
    refuse(".workbench/specs/third-spec");
    hook(phrase);
    expect(JSON.parse(confirmEvents().at(-1)!.payload_json).doc_path).toBe(directory + "/ssot.md");
    expect(f.ledger.freezeSpec({ task_id: id }).spec.spec_dir).toBe(directory);
  });
}
