import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { handleLedgerHook } from "../../src/hooks/ledger-hook";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { readPending } from "../../src/rex/pending";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");
const id = "revision-regression";
const session = "fixture-operator";
const ssot = "# Requirements\n\nOriginal invariant.\n\n## Assumptions & Missing Inputs\n- NONE\n";
const revised = ssot.replace("Original invariant.", "Revised requirement.");

function put(name: string, text: string) {
  const dir = join(f.root, ".workbench/specs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
}

function prompt() {
  return handleLedgerHook(f.root, {
    hook_event_name: "UserPromptSubmit",
    session_id: session,
    cwd: f.root,
    prompt: "确认规格 " + id,
  }).userPromptContext;
}

function pending() {
  return readPending(f.root, session).pending.find((item) => item.kind === "spec" && item.id === id);
}

function events() {
  return f.ledger.getTaskEvents(id);
}

function confirmations() {
  return events().filter((event) => event.event_type === "SPEC_CONFIRMED");
}

function openAndFreeze(historical = false) {
  if (historical) {
    // Old full tasks had no assumptions or confirmation gate in TASK_OPENED.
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
        payload: { title: id, endpoint: "local", workflow_version: "0.5", verification_depth: "full" },
      });
    });
  } else {
    f.ledger.openTask({ task_id: id, title: id, endpoint: "local", depth: "full" });
  }
  put("ssot.md", ssot);
  if (!historical) {
    prompt();
    expect(confirmations()).toHaveLength(1);
  }
  put("tech-spec.md", "Technical design\n");
  put("test-spec.md", "Acceptance tests\n");
  f.ledger.freezeSpec({ task_id: id });
}

function amend(scope: "requirement" | "invariant", bytes: string) {
  f.ledger.amendSpec({ task_id: id, scope, reason: "Operator approved the revision" });
  put("ssot.md", bytes);
}

test.each([true, false])(
  "an earlier requirement cannot authorize a different SSOT from a subsequent invariant revision (confirmed: %s)",
  (confirmed) => {
    openAndFreeze();
    amend("requirement", revised);
    if (!confirmed) {
      const before = events();
      expect(() => f.ledger.freezeSpec({ task_id: id })).toThrow();
      expect(events()).toEqual(before);
    }
    expect(pending()).toBeDefined();
    prompt();
    expect(confirmations()).toHaveLength(2);
    f.ledger.freezeSpec({ task_id: id });
    amend("invariant", revised.replace("Revised requirement.", "Independent invariant revision."));
    const prior = events();
    expect(() => f.ledger.freezeSpec({ task_id: id })).toThrow();
    expect(events()).toEqual(prior);
    expect(pending()).toBeDefined();
    prompt();
    expect(confirmations()).toHaveLength(3);
    f.ledger.freezeSpec({ task_id: id });
    const before = events();
    expect(pending()).toBeUndefined();
    expect(prompt()).toContain("未生效");
    expect(events()).toEqual(before);
  },
);

test("a same-content lock-only refreeze preserves legitimate supplemental confirmation", () => {
  openAndFreeze();
  f.git("branch", "revision-regression");
  f.ledger.attachRepo({ task_id: id, repo: "service", branch: "revision-regression", head_sha: f.head });
  amend("requirement", revised);
  expect(() => f.ledger.freezeSpec({ task_id: id })).toThrow();
  expect(pending()).toBeDefined();
  prompt();
  expect(confirmations()).toHaveLength(2);
  f.ledger.freezeSpec({ task_id: id });
  const locked = f.ledger.freezeSpec({ task_id: id, locked_test_globs: ["code.txt"] }).spec;
  expect(locked.locked_test_files["service/code.txt"]).toBeDefined();
  expect(pending()).toBeUndefined();
  expect(f.ledger.getSpecState(id)).toMatchObject({
    ssot_confirmed_sha256: createHash("sha256").update(revised).digest("hex"),
  });
  const before = events();
  expect(pending()).toBeUndefined();
  expect(prompt()).toContain("未生效");
  expect(events()).toEqual(before);
});

test("an old full task without the assumptions gate rejects declared OPEN items on reconfirmation", () => {
  openAndFreeze(true);
  expect(confirmations()).toEqual([]);
  amend("requirement", revised.replace("- NONE", "- OPEN: Missing revision scope"));
  expect(() => f.ledger.freezeSpec({ task_id: id })).toThrow();
  const before = events();
  expect(pending()).toBeUndefined();
  expect(prompt()).toContain("未生效");
  expect(events()).toEqual(before);
  put("ssot.md", revised);
  expect(pending()).toBeDefined();
  prompt();
  expect(confirmations()).toHaveLength(1);
  expect(f.ledger.getSpecState(id).ssot_confirmed_sha256).toBe(
    createHash("sha256").update(revised).digest("hex"),
  );
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
});

test("a historical requirement refreeze can still receive its supplemental confirmation on replay", () => {
  openAndFreeze();
  const before = confirmations()[0];
  const original = events().find((event) => event.event_type === "SPEC_FROZEN")!;
  amend("requirement", revised);
  const payload = JSON.parse(original.payload_json);
  payload.hashes.ssot = createHash("sha256").update(revised).digest("hex");
  const historicalFreeze = withImmediateTx(f.ledger.db, () =>
    appendEventInTx(f.ledger.db, {
      task_id: id,
      actor: "agent",
      event_type: "SPEC_FROZEN",
      payload,
    }),
  );
  expect(f.ledger.getSpecState(id).state).toBe("FROZEN");
  expect(confirmations()).toEqual([before]);
  expect(pending()).toBeDefined();
  prompt();
  const receipt = confirmations().at(-1)!;
  expect(receipt.seq).toBeGreaterThan(historicalFreeze.seq);
  expect(receipt).toMatchObject({ actor: "human", session_id: session });
  expect(f.ledger.getSpecState(id).ssot_confirmed_sha256).toBe(payload.hashes.ssot);
  expect(f.ledger.freezeSpec({ task_id: id }).spec.state).toBe("FROZEN");
  expect(confirmations()).toHaveLength(2);
});
