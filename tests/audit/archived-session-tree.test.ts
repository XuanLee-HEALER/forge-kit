import { expect, test } from "bun:test";
import { auditTask } from "../../src/audit/archive/files";
import { buildAudit } from "../../src/audit/archive/summary";
import { captureEvidence } from "../../src/audit/archive/summary-evidence";
import { Ledger } from "../../src/ledger/store";
import { appendEventInTx } from "../../src/ledger/transactions";
import { auditFixture, row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
import { bootstrap, sandbox } from "../helpers/sandbox";

function turn(at: number, id: string, type: "task_started" | "task_complete") {
  return row(at, "event_msg", { type, turn_id: id });
}

function completeUsage(id: string) {
  return [
    turn(1, id, "task_started"),
    row(1, "turn_context", { turn_id: id, model: "fixture-model", effort: "low" }),
    tokenCount(2, tokens(10, 2, 0, 3, 0)),
    turn(4, id, "task_complete"),
  ];
}

function withSourceAudit(run: (fixture: ReturnType<typeof auditFixture>) => void) {
  const s = sandbox();
  const previous = process.env.FORGE_CODEX_SESSIONS_DIR;
  try {
    s.fresh();
    const f = auditFixture({ ...s, forge: bootstrap });
    process.env.FORGE_CODEX_SESSIONS_DIR = s.env.FORGE_CODEX_SESSIONS_DIR;
    run(f);
  } finally {
    if (previous === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
    else process.env.FORGE_CODEX_SESSIONS_DIR = previous;
    s.cleanup();
  }
}

const cipher = (at: number, value: string) =>
  row(at, "response_item", { type: "reasoning", encrypted_content: value });

test(
  "M3 A01 build, audit, close and archive preserve v1 session fields",
  () =>
    withSourceAudit((f) => {
      const task = "archive-tree";
      const root = "fixture-tree-parent@example.invalid";
      f.open(task, ["--session-id", root]);
      f.put(root, [
        ...completeUsage("first"),
        turn(5, "second", "task_started"),
        turn(8, "second", "task_complete"),
        cipher(9, "root-ciphertext"),
        row(10, "response_item", { type: "function_call", call_id: "call", name: "shell", arguments: "{}" }),
        row(11, "response_item", { type: "function_call_output", call_id: "call", output: "ok" }),
      ]);
      f.put("middle", [...completeUsage("middle"), cipher(6, "middle-one"), cipher(7, "middle-two")], {
        parent: root,
        role: "executor",
      });
      f.put("leaf", completeUsage("leaf"), { parent: "middle", role: "implementer" });

      const check = (summary: ReturnType<typeof buildAudit>["summary"]) => {
        expect(summary.schema_version).toBe(1);
        const nodes = new Map(summary.sessions.map((node) => [node.session_id, node]));
        expect([...nodes.keys()].sort()).toEqual(["[redacted email]", "leaf", "middle"]);
        expect(nodes.get("[redacted email]")).toMatchObject({
          parent_session_id: null,
          turns: 2,
          encrypted_count: 1,
          started_at: timestamp(0),
          ended_at: timestamp(11),
          tool_calls: 1,
          usage: { total_tokens: 13 },
        });
        expect(nodes.get("middle")).toMatchObject({
          parent_session_id: nodes.get("[redacted email]")!.session_id,
          turns: 1,
          encrypted_count: 2,
          role: "executor",
          model: "fixture-model",
        });
        expect(nodes.get("leaf")).toMatchObject({
          parent_session_id: "middle",
          turns: 1,
          encrypted_count: 0,
        });
        expect(summary.usage.total_tokens).toBe(39);
        expect(summary.active_ms).toBe(6000);
        expect(summary.warnings.join(" ")).toMatch(/encrypt/i);
        for (const marker of [root, "root-ciphertext", "middle-one", "middle-two"]) {
          expect(JSON.stringify(summary).includes(marker)).toBe(false);
        }
      };
      const ledger = new Ledger(f.s.work);
      try {
        check(buildAudit(captureEvidence(ledger, task), true).summary);
        auditTask(ledger, task);
        check(f.summary(task));
      } finally {
        ledger.closeDb();
      }
      f.json("close", task);
      const closed = f.summary(task);
      check(closed);
      expect(closed.status).toBe("CLOSED");
      f.json("archive", task);
      const rebuilt = f.summary(task);
      check(rebuilt);
      expect(rebuilt.sessions).toEqual(closed.sessions);
      expect(rebuilt.warnings).toEqual(closed.warnings);
    }),
  30_000,
);

test(
  "M3 A02 unresolved parent and turn evidence stays unknown while valid links survive",
  () =>
    withSourceAudit((f) => {
      const task = "incomplete-tree";
      f.open(task, ["--session-id", "root"]);
      f.put("root", completeUsage("root"));
      f.put("valid", completeUsage("valid"), { parent: "root", role: "executor" });

      for (const [id, parent] of [
        ["missing", "absent"],
        ["conflict", "root"],
        ["self", "self"],
        ["cycle-one", "cycle-two"],
        ["cycle-two", "cycle-one"],
        ["filtered-parent", "root"],
        ["out-of-window", "filtered-parent"],
      ]) {
        f.put(id, completeUsage(id), {
          parent,
          role: "executor",
          startedAt: id === "filtered-parent" ? timestamp(-1) : timestamp(0),
        });
      }
      f.put("conflict", completeUsage("conflict"), {
        parent: "missing",
        archive: true,
        role: "executor",
      });
      for (const [id, evidence] of [
        ["no-start", [turn(9, "dangling", "task_complete")]],
        ["no-end", [turn(9, "dangling", "task_started")]],
        ["contradiction", [turn(10, "backwards", "task_started"), turn(9, "backwards", "task_complete")]],
        ["undetermined", ["malformed JSON between complete records"]],
      ] as const) {
        f.put(id, [...completeUsage(id), ...evidence], { parent: "root", role: "executor" });
      }

      const ledger = new Ledger(f.s.work);
      try {
        for (const session_id of ["missing", "self", "cycle-one", "out-of-window"]) {
          appendEventInTx(ledger.db, {
            task_id: task,
            event_type: "DECISION_RECORDED",
            actor: "user",
            session_id,
            payload: { key: "fixture", summary: "Additional archive anchor" },
            ts: timestamp(0),
          });
        }
        const { summary } = buildAudit(captureEvidence(ledger, task), false);
        const nodes = new Map(summary.sessions.map((node) => [node.session_id, node]));
        expect([...nodes.keys()].sort()).toEqual([
          "conflict",
          "contradiction",
          "cycle-one",
          "cycle-two",
          "missing",
          "no-end",
          "no-start",
          "out-of-window",
          "root",
          "self",
          "undetermined",
          "valid",
        ]);
        for (const id of ["root", "missing", "conflict", "out-of-window", "self", "cycle-one", "cycle-two"]) {
          expect(nodes.get(id)?.parent_session_id, id).toBeNull();
        }
        for (const id of ["no-start", "no-end", "contradiction", "undetermined"]) {
          expect(nodes.get(id), id).toMatchObject({ parent_session_id: "root", turns: null });
        }
        expect(nodes.get("valid")).toMatchObject({ parent_session_id: "root", turns: 1 });
        expect(summary.warnings.join(" ")).toMatch(/missing parent/i);
        expect(summary.warnings.join(" ")).toMatch(/conflicting.*parent/i);
        expect(summary.warnings.join(" ")).toMatch(/cycle/i);
        expect(summary.warnings.join(" ")).toMatch(/turn boundar/i);
      } finally {
        ledger.closeDb();
      }
    }),
  30_000,
);
