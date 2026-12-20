import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleLedgerHook } from "../../src/hooks/ledger-hook";
import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/transactions";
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

test("confirmation precedes derived documents, and lock-only freezes and amendments reuse the freeze", () => {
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
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
  expect(confirmEvents()).toHaveLength(1);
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
