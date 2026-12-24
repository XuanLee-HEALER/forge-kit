import { expect, test } from "bun:test";
import { readFileSync, renameSync } from "node:fs";
import type { Summary } from "../../src/ledger/archive/summary";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { auditCommand } from "./audit-http-fixture";
import { writeFixtureFile } from "./http-fixture";
import {
  row,
  sessionFixture,
  sessionListPath,
  taskWithSession,
  timestamp,
  transcriptPath,
  turn,
  type SessionList,
} from "./session-fixture";

const oldPrompt = "Some archived parent relationships are unknown.";

function archiveTree(f: ReturnType<typeof sessionFixture>, id: string, overlap?: string) {
  const instance = f.workspace("alpha");
  const env = { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions };
  auditCommand(instance.path, env, [
    "ledger",
    "open",
    "--id",
    id,
    "--title",
    id,
    "--endpoint",
    "investigation",
    "--depth",
    "targeted",
    "--session-id",
    "tree-root",
  ]);
  instance.ledger!.db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(timestamp(-5), id);
  if (overlap) taskWithSession(instance.ledger!, overlap, { session: "tree-root", start: 1 });
  for (const [session, parent, count] of [
    ["tree-root", undefined, 0],
    ["tree-middle", "tree-root", 2],
    ["tree-leaf", "tree-middle", 1],
  ] as const) {
    f.rollout(
      session,
      [
        turn(2, "complete", "task_started"),
        row(2, "turn_context", { turn_id: "complete", model: "tree-model", effort: "low" }),
        tokenCount(3, tokens(17, 7, 0, 4, 0)),
        ...Array.from({ length: count }, (_, i) =>
          row(4, "response_item", { type: "reasoning", encrypted_content: `tree-cipher-${i}` }),
        ),
        turn(5, "complete", "task_complete"),
      ],
      { parent, role: parent ? "executor" : undefined },
    );
  }
  auditCommand(instance.path, env, ["ledger", "close", id]);
  f.registry();
  return { ...instance, env };
}

test("M3 A01 HTTP reconstructs the archived tree without inspecting unavailable rollouts", async () => {
  const f = sessionFixture();
  try {
    const task = "archived-tree";
    const instance = archiveTree(f, task);
    auditCommand(instance.path, instance.env, ["ledger", "archive", task]);
    const server = await f.start();
    const route = sessionListPath("alpha", task);
    await f.json(server, transcriptPath("alpha", task, "tree-root"));
    const calibration = await server.probe();
    expect(calibration.entries.some(({ operation }) => ["readdir", "opendir"].includes(operation))).toBe(
      true,
    );
    expect(calibration.reads.some(({ bytes }) => bytes > 0)).toBe(true);

    const archived = `${instance.path}/.workbench/audit/${task}/summary.json`;
    const snapshot = readFileSync(archived);
    renameSync(f.sessions, f.sessions + "-removed");
    // A regular file in place of the root prevents enumeration even if the test runner is privileged.
    writeFixtureFile(f.sessions, "not a rollout directory");
    const tree = await f.json<SessionList>(server, route);
    expect(tree).toMatchObject({ task_id: task, source: "archive" });
    expect(
      tree.sessions.map(({ session_id, parent_session_id, turns, encrypted_count }) => [
        session_id,
        parent_session_id,
        turns,
        encrypted_count,
      ]),
    ).toEqual([
      ["tree-leaf", "tree-middle", 1, 1],
      ["tree-middle", "tree-root", 1, 2],
      ["tree-root", null, 1, 0],
    ]);
    expect(tree.warnings).not.toContain(oldPrompt);
    expect(JSON.stringify(tree).includes("tree-cipher-")).toBe(false);
    expect(readFileSync(archived)).toEqual(snapshot);
    const activity = await server.probe();
    expect(activity.entries).toEqual([]);
    expect(activity.reads).toEqual([]);
    expect(activity.watchPaths).toEqual([]);
  } finally {
    await f.close();
  }
});

test("M3 A02 archived stats are masked under overlap but relationships remain visible", async () => {
  const f = sessionFixture();
  try {
    const task = "first-window";
    archiveTree(f, task, "peer-window");
    const server = await f.start();
    const tree = await f.json<SessionList>(server, sessionListPath("alpha", task));
    expect(tree.sessions.map(({ session_id, parent_session_id }) => [session_id, parent_session_id])).toEqual(
      [
        ["tree-leaf", "tree-middle"],
        ["tree-middle", "tree-root"],
        ["tree-root", null],
      ],
    );
    expect(tree.warnings).toContain("Archived statistics may cover overlapping task windows.");
    expect(tree.warnings).not.toContain(oldPrompt);
    for (const node of tree.sessions) {
      expect(node).toMatchObject({
        model: null,
        effort: null,
        started_at: null,
        ended_at: null,
        duration_ms: null,
        turns: null,
        tool_calls: null,
        encrypted_count: null,
        usage: {
          uncached_input_tokens: null,
          cached_input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          cache_hit_rate: null,
        },
      });
    }
  } finally {
    await f.close();
  }
});

test("M3 A02 each optional v1 field may be absent; invalid present fields are damaged", async () => {
  const f = sessionFixture();
  try {
    const task = "legacy-tree";
    const instance = archiveTree(f, task);
    const route = sessionListPath("alpha", task);
    const server = await f.start();
    const original = JSON.parse(f.read(`${instance.path}/.workbench/audit/${task}/summary.json`)) as Summary;
    const cli = () =>
      auditCommand<{ coverage: Record<string, number>; usage?: { total_tokens: number } }>(
        instance.path,
        instance.env,
        ["ledger", "cost", task, "--json"],
      );
    for (const key of ["parent_session_id", "turns", "encrypted_count"] as const) {
      const summary = structuredClone(original);
      for (const session of summary.sessions) Reflect.deleteProperty(session, key);
      f.summary(instance.path, task, summary);
      const tree = await f.json<SessionList>(server, route);
      expect(tree.sessions).toHaveLength(3);
      const root = tree.sessions.find(({ session_id }) => session_id === "tree-root");
      expect(root?.[key]).toBeNull();
      expect(tree.warnings.includes(oldPrompt)).toBe(key === "parent_session_id");
      expect(cli()).toMatchObject({
        coverage: { readable_summaries: 1, damaged_summaries: 0 },
        usage: { total_tokens: 63 },
      });
    }
    const badCounts = [-1, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const [key, invalid] of [
      ["parent_session_id", ["", 7]],
      ["turns", badCounts],
      ["encrypted_count", [...badCounts, null]],
    ] as const) {
      for (const value of invalid) {
        const summary = structuredClone(original);
        const node = summary.sessions[0];
        Reflect.set(node, key, value);
        f.summary(instance.path, task, summary);
        const tree = await f.json<SessionList>(server, route);
        expect(tree.sessions).toEqual([]);
        expect(tree.warnings).toContain("The task audit summary could not be safely read.");
        expect(cli().coverage).toMatchObject({
          readable_summaries: 0,
          missing_summaries: 0,
          damaged_summaries: 1,
        });
      }
    }
  } finally {
    await f.close();
  }
}, 30_000);
