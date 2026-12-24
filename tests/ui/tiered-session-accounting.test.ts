import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Summary } from "../../src/ledger/archive/summary";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { auditCommand } from "./audit-http-fixture";
import { taskPath, writeFixtureFile } from "./http-fixture";
import {
  encodeRecord,
  eventAnchor,
  row,
  sessionFixture,
  sessionListPath,
  taskWithSession,
  timestamp,
  turn,
  type SessionList,
} from "./session-fixture";

const task = "review-tree";
const model = "fixture-review";
const legacyModel = "fixture-historical";
const rolloutDate = timestamp(0).slice(0, 10).replaceAll("-", "/");
const rolloutFile = (id: string) => `${rolloutDate}/rollout-${id}.jsonl`;
const pricedModels = `
[pricing."${model}"]
input_per_1m = 1000000
cached_input_per_1m = 2000000
output_per_1m = 3000000

[pricing."${legacyModel}"]
input_per_1m = 3000000
cached_input_per_1m = 4000000
output_per_1m = 5000000
`;

const expected = [
  { id: "tree-root", parent: null, role: "main", tokens: 13, cost: 21, subtree: [195, 445] },
  {
    id: "tree-controller",
    parent: "tree-root",
    role: "review-controller",
    tokens: 26,
    cost: 42,
    subtree: [182, 424],
  },
  {
    id: "tree-worker-a",
    parent: "tree-controller",
    role: "reviewer-quality",
    tokens: 39,
    cost: 63,
    subtree: [104, 298],
  },
  { id: "tree-worker-b", parent: "tree-controller", role: "reviewer-quality", tokens: 52, cost: 84 },
  { id: "tree-history", parent: "tree-worker-a", role: "implementer", tokens: 65, cost: 235 },
] as const;

function records(id: string, weight: number, pricedModel = model) {
  return [
    turn(1, id, "task_started"),
    row(1, "turn_context", { turn_id: id, model: pricedModel, effort: "high" }),
    tokenCount(2, tokens(10 * weight, 2 * weight, 0, 3 * weight, 0)),
    turn(4, id, "task_complete"),
  ];
}

function checkTree(result: SessionList, source: "live" | "archive") {
  expect(result).toMatchObject({ task_id: task, source });
  expect(result.sessions.map(({ session_id }) => session_id).sort()).toEqual(
    expected.map(({ id }) => id).sort(),
  );
  for (const account of expected) {
    const node = result.sessions.find(({ session_id }) => session_id === account.id);
    expect(node).toMatchObject({
      parent_session_id: account.parent,
      role: account.role,
      usage: { total_tokens: account.tokens },
      estimated_cost_usd: account.cost,
    });
    if ("subtree" in account) {
      expect(node).toMatchObject({
        subtree: { usage: { total_tokens: account.subtree[0] }, estimated_cost_usd: account.subtree[1] },
      });
    } else expect(node).not.toHaveProperty("subtree");
  }
}

test("R10 deep native and historical rollouts are attributed and priced once in audit and Observatory", async () => {
  const f = sessionFixture();
  try {
    const { ledger, path } = f.workspace("alpha");
    const scoped = ledger!;
    const env = { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions };
    auditCommand(path, env, [
      "ledger",
      "open",
      "--id",
      task,
      "--title",
      task,
      "--endpoint",
      "investigation",
      "--depth",
      "targeted",
      "--session-id",
      "tree-root",
    ]);
    scoped.db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(timestamp(-10), task);
    taskWithSession(scoped, "different-task", { session: "tree-foreign" });
    eventAnchor(scoped, task, "tree-controller", "quality");
    const models = join(path, ".workbench/models.toml");
    writeFixtureFile(models, f.read(models) + pricedModels);

    // Write leaves before parents and give duplicates and foreign sessions much larger usage.
    f.rollout("tree-worker-b", records("tree-worker-b", 4), {
      parent: "tree-controller",
      role: "reviewer-quality",
      file: rolloutFile("01"),
    });
    const legacy = row(0, "session_meta", {
      thread_id: "tree-history",
      session_id: "tree-worker-a",
      started_at: timestamp(0),
      source: {
        subagent: {
          thread_spawn: { parent_thread_id: "tree-worker-a", agent_role: "implementer", depth: 3 },
        },
      },
    });
    writeFixtureFile(
      join(f.sessions, rolloutFile("02")),
      [legacy, ...records("tree-history", 5, legacyModel)].map(encodeRecord).join(""),
    );
    f.rollout("tree-worker-a", records("tree-worker-a", 3), {
      parent: "tree-controller",
      role: "reviewer-quality",
      file: rolloutFile("03"),
    });
    f.rollout("tree-worker-a", records("tree-worker-a", 300), {
      parent: "tree-controller",
      role: "reviewer-quality",
      archived: true,
    });
    f.rollout("tree-root", records("tree-root", 1), { file: rolloutFile("04") });
    f.rollout("tree-controller", records("tree-controller", 2), {
      parent: "tree-root",
      role: "review-controller",
      file: rolloutFile("05"),
    });
    for (const [id, parent] of [
      ["tree-orphan", "missing"],
      ["tree-cycle-a", "tree-cycle-b"],
      ["tree-cycle-b", "tree-cycle-a"],
      ["tree-foreign", undefined],
      ["tree-foreign-child", "tree-foreign"],
    ] as const) {
      f.rollout(id, records(id, 100), { parent, role: "reviewer-quality", file: rolloutFile(id) });
    }

    f.registry();
    const server = await f.start();
    const sessionRoute = sessionListPath("alpha", task);
    const live = await f.json<SessionList>(server, sessionRoute);
    checkTree(live, "live");
    expect(live.warnings).toEqual(
      expect.arrayContaining([expect.stringMatching(/parent session/i), expect.stringMatching(/cycle/i)]),
    );
    const foreign = await f.json<SessionList>(server, sessionListPath("alpha", "different-task"));
    expect(foreign.sessions.map(({ session_id }) => session_id)).toEqual([
      "tree-foreign",
      "tree-foreign-child",
    ]);

    auditCommand(path, env, ["ledger", "close", task]);
    const audit = JSON.parse(f.read(join(path, ".workbench/audit", task, "summary.json"))) as Summary;
    expect(audit.usage.total_tokens).toBe(195);
    expect(audit.sessions.map(({ session_id }) => session_id).sort()).toEqual(
      expected.map(({ id }) => id).sort(),
    );
    for (const account of expected) {
      const session = audit.sessions.find(({ session_id }) => session_id === account.id);
      const usedModel = account.id === "tree-history" ? legacyModel : model;
      expect(session).toMatchObject({
        parent_session_id: account.parent,
        role: account.role,
        usage: { total_tokens: account.tokens },
        usage_by_model: { [usedModel]: { total_tokens: account.tokens } },
      });
    }
    expect(audit.by_role).toMatchObject({
      main: { total_tokens: 13 },
      "review-controller": { total_tokens: 26 },
      "reviewer-quality": { total_tokens: 91 },
      implementer: { total_tokens: 65 },
    });
    const cost = { usage: { total_tokens: 195 }, estimated_cost: 445 };
    expect(auditCommand(path, env, ["ledger", "cost", task, "--json"])).toMatchObject(cost);
    expect(await f.json(server, taskPath("alpha", task) + "/cost")).toMatchObject(cost);
    checkTree(await f.json<SessionList>(server, sessionRoute), "archive");
  } finally {
    await f.close();
  }
});

test("R10 mirror reconciliation counts distinct ordinals at the same timestamp", async () => {
  const f = sessionFixture();
  try {
    const { ledger, path } = f.workspace("alpha");
    const id = "ordinal-review";
    const env = { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions };
    auditCommand(path, env, [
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
      id,
    ]);
    ledger!.db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(timestamp(-10), id);
    const models = join(path, ".workbench/models.toml");
    writeFixtureFile(models, f.read(models) + pricedModels);

    const [start, context, input, end] = records(id, 1);
    const initial = { ...input, ordinal: 10 };
    const additional = { ...tokenCount(2, tokens(20, 4, 0, 6, 0)), ordinal: 11 };
    f.rollout(id, [start, context, initial, end], { file: rolloutFile(id) });
    f.rollout(id, [start, context, initial, additional, end], { archived: true });

    auditCommand(path, env, ["ledger", "close", id]);
    expect(auditCommand(path, env, ["ledger", "cost", id, "--json"])).toMatchObject({
      usage: { total_tokens: 39 },
      estimated_cost: 63,
    });
  } finally {
    await f.close();
  }
});
