import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { auditTask } from "../../src/ledger/archive/files";
import { buildAudit } from "../../src/ledger/archive/summary";
import { captureEvidence } from "../../src/ledger/archive-facts/summary-evidence";
import { Ledger } from "../../src/ledger/store";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { auditFixture, row, timestamp, tokenCount, tokens, withAudit } from "../helpers/audit-cli";
import { reviewSession } from "../helpers/review-session";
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
        expect(summary.warnings.join(" ")).not.toMatch(/encrypt/i);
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

test(
  "A3 archive-only anchors retain encrypted counts and diagnose real gaps",
  () =>
    withAudit((f) => {
      const task = "archive-only";
      const id = reviewSession(task);
      delete f.s.env.FORGE_CODEX_SESSIONS_DIR;
      f.s.env.CODEX_HOME = join(f.s.work, ".codex-fixture");
      f.open(task);
      const records = completeUsage(id);
      const archive = () => {
        f.json("archive", task, "--session", id);
        return f.summary(task);
      };

      f.put(id, [...records.slice(0, -1), cipher(3, "synthetic-ciphertext"), records[3]!], {
        archive: true,
      });
      expect(existsSync(join(f.s.env.CODEX_HOME, "sessions"))).toBe(false);
      const complete = archive();
      expect(complete).toMatchObject({
        archive_status: "complete",
        warnings: [],
        billing_usage_incomplete: false,
        usage: { total_tokens: 13 },
        sessions: [{ session_id: id, turns: 1, encrypted_count: 1 }],
      });
      expect(f.read(task, "trace.jsonl")).not.toContain("synthetic-ciphertext");
      expect(f.json("stats", "--json").tasks.by_status.OPEN).toBe(1);

      f.put(id, [...records.slice(0, -1), cipher(3, "synthetic-ciphertext")], { archive: true });
      const missing = archive();
      expect(missing.archive_status).toBe("partial");
      expect(missing.warnings.join(" ")).toMatch(/turn boundar/i);
      expect(missing.sessions[0].encrypted_count).toBe(1);

      f.put(
        id,
        [...records.slice(0, -1), cipher(3, "synthetic-ciphertext"), "{ damaged record", records[3]!],
        {
          archive: true,
        },
      );
      const damaged = archive();
      expect(damaged.archive_status).toBe("partial");
      expect(damaged.warnings.join(" ")).toMatch(/malform|invalid|corrupt|unparseable/i);
      expect(damaged.sessions[0].encrypted_count).toBe(1);
    }),
  30_000,
);

test(
  "A4 attributes reviewer and implementer usage and projects the actual wrapped command",
  () =>
    withAudit((f) => {
      const task = "role-attribution";
      const id = reviewSession(task);
      const roles = [
        ["reviewer", "review", 2],
        ["reviewer-business", "review", 3],
        ["reviewer-quality", "review", 5],
        ["reviewer-simplify", "review", 7],
        ["reviewer-comments", "review", 11],
        ["implementer", "impl", 13],
        ["fixture-unknown", "unclassified", 17],
      ] as const;
      f.open(task);
      const commands = [
        ["forge verify --task role-attribution --mode all", "verify", 19],
        ["forge ledger review-record role-attribution --role quality", "review", 23],
        ["git status --short", "unclassified", 29],
      ] as const;
      f.put(
        id,
        commands.flatMap(([cmd, stage, input], index) => {
          const at = index * 10;
          return [
            turn(at + 1, stage, "task_started"),
            row(at + 2, "turn_context", { turn_id: stage, model: "fixture-model" }),
            row(at + 3, "response_item", {
              type: "custom_tool_call",
              name: "exec",
              call_id: stage,
              input: `const result = await tools.exec_command({cmd: ${JSON.stringify(cmd)}}); text(result.output);`,
            }),
            row(at + 4, "response_item", {
              type: "custom_tool_call_output",
              call_id: stage,
              output: "fixture output",
            }),
            tokenCount(at + 5, tokens(input, 0, 0, 0, 0)),
            turn(at + 6, stage, "task_complete"),
          ];
        }),
      );
      for (const [role, , input] of roles) {
        f.put(
          reviewSession(role),
          [
            turn(1, role, "task_started"),
            row(2, "turn_context", { turn_id: role, model: "fixture-model" }),
            tokenCount(3, tokens(input, 0, 0, 0, 0)),
            turn(4, role, "task_complete"),
          ],
          { parent: id, role },
        );
      }

      f.json("archive", task, "--session", id);
      const summary = f.summary(task);
      expect(summary.usage_entries).toHaveLength(roles.length + commands.length);
      for (const [role, stage, total_tokens] of roles) {
        const entries = summary.usage_entries.filter(
          (entry: { session_id: string }) => entry.session_id === reviewSession(role),
        );
        expect(entries).toEqual([
          expect.objectContaining({
            role: role === "fixture-unknown" ? "other" : role,
            stage,
            usage: expect.objectContaining({ total_tokens }),
          }),
        ]);
      }
      const trace = f.trace(task);
      for (const [cmd, stage, total_tokens] of commands) {
        expect(summary.usage_entries).toContainEqual(
          expect.objectContaining({
            session_id: id,
            stage,
            usage: expect.objectContaining({ total_tokens }),
          }),
        );
        expect(trace).toContainEqual(
          expect.objectContaining({
            kind: "tool_call",
            call_id: stage,
            parameters: { cmd },
          }),
        );
      }
      const expectedTotal = [...roles, ...commands].reduce((sum, [, , count]) => sum + count, 0);
      expect(summary.usage.total_tokens).toBe(expectedTotal);
      expect(summary.by_stage).toMatchObject({
        verify: { total_tokens: 19 },
        review: { total_tokens: 51 },
        impl: { total_tokens: 13 },
        unclassified: { total_tokens: 46 },
      });
      for (const dimension of [summary.by_role, summary.by_stage, summary.by_model]) {
        const total = Object.values(dimension as Record<string, { total_tokens: number | null }>).reduce(
          (sum, { total_tokens }) => sum + (total_tokens ?? 0),
          0,
        );
        expect(total).toBe(expectedTotal);
      }
      expect(f.json("stats", "--json").tasks.by_status.OPEN).toBe(1);
    }),
  30_000,
);
