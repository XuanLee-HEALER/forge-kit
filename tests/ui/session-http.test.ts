import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { writeFixtureFile } from "./http-fixture";
import {
  encodeRecord,
  eventAnchor,
  message,
  noMarkers,
  row,
  rolloutBody,
  sessionFixture,
  sessionListPath,
  type SessionList,
  taskWithSession,
  timestamp,
  toolCall,
  toolOutput,
  transcriptPath,
  type Transcript,
  turn,
} from "./session-fixture";
import { subscribe } from "./sse-fixture";

const selectedTask = "same-task";
const list = sessionListPath("alpha", selectedTask);
const page = (session: string, params?: Record<string, string>) =>
  transcriptPath("alpha", selectedTask, session, params);

test("T01 session endpoints use the loopback authority and read without persistent side effects", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    const b = f.workspace("bravo");
    const ledger = a.ledger!;
    for (const workspace of [a, b]) workspace.ledger!.db.run("PRAGMA journal_mode=DELETE");
    taskWithSession(ledger, selectedTask, { session: "session-alpha" });
    taskWithSession(b.ledger!, selectedTask, { session: "session-bravo" });
    taskWithSession(ledger, "outside-task", { session: "session-outside" });
    taskWithSession(ledger, "closed-task", { status: "CLOSED", end: 30 });
    const sentinel = "ALPHA_READONLY_MARKER";
    const file = f.rollout("session-alpha", [message(1, "user", sentinel)]);
    f.rollout("session-bravo", [message(1, "user", "BRAVO_READONLY_MARKER")]);
    f.rollout("session-outside", [message(1, "user", "OUTSIDE_READONLY_MARKER")]);
    const summary = f.summary(a.path, "closed-task", {
      task_id: "closed-task",
      sessions: [{ session_id: "session-alpha", role: "main" }],
    });
    const before = [a.dbPath, b.dbPath, file, summary].map((path) => [path, readFileSync(path)] as const);
    const sqlite = () => ledger.db.query("PRAGMA user_version").get();
    const version = sqlite();
    f.registry();
    const server = await f.start();
    const port = server.port;
    const origin = `http://127.0.0.1:${port}`;
    const sse = "/api/events?instance=alpha";
    const controller = new AbortController();
    try {
      const response = await fetch(origin + sse, {
        headers: { Origin: origin },
        signal: controller.signal,
        proxy: "",
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    } finally {
      controller.abort();
    }
    expect((await f.json<SessionList>(server, list)).sessions.map(({ session_id }) => session_id)).toEqual([
      "session-alpha",
    ]);
    expect((await f.json<SessionList>(server, sessionListPath("alpha", "closed-task"))).source).toBe(
      "archive",
    );
    expect(JSON.stringify(await f.json(server, page("session-alpha"))).includes(sentinel)).toBe(true);
    expect(await f.json(server, "/api/health")).toMatchObject({ host: "127.0.0.1", port });
    for (const route of [list, page("session-alpha"), sse]) {
      for (const denied of [
        { host: `offsite.invalid:${port}` },
        { origin: `http://localhost:${port}` },
        { origin: `http://127.0.0.1:${port === 9 ? 10 : 9}` },
      ]) {
        const result = await f.exchange(server, route, denied);
        expect(result.status).toBe(403);
        expect(result.headers["access-control-allow-origin"]).toBeUndefined();
        noMarkers(result.body, [sentinel, "event:"]);
      }
      for (const method of ["POST", "OPTIONS"]) {
        const result = await f.exchange(server, route, { origin, method });
        expect(result.status).toBe(405);
        expect(result.headers.allow).toBe("GET");
        noMarkers(result.body, [sentinel, "event:"]);
      }
    }
    for (const [path, bytes] of before) expect(readFileSync(path).equals(bytes)).toBe(true);
    expect(sqlite()).toEqual(version);
    expect(existsSync(f.calls)).toBe(false);

    const currentPath = b.dbPath + ".current";
    renameSync(b.dbPath, currentPath);
    const incompatible = new Database(b.dbPath);
    incompatible.run(
      "PRAGMA user_version=1; CREATE TABLE old_tasks(value TEXT); INSERT INTO old_tasks VALUES ('kept')",
    );
    incompatible.close();
    const old = readFileSync(b.dbPath);
    const bravoList = sessionListPath("bravo", selectedTask);
    const bravoTranscript = transcriptPath("bravo", selectedTask, "session-bravo");
    for (const route of [bravoList, bravoTranscript]) {
      const error = await f.json(server, route, 503);
      expect(error).toEqual({
        error: { code: "ledger_incompatible", message: expect.any(String), retryable: true },
      });
    }
    expect(readFileSync(b.dbPath).equals(old)).toBe(true);
    renameSync(currentPath, b.dbPath);
    expect((await f.json<SessionList>(server, bravoList)).sessions[0].session_id).toBe("session-bravo");
    expect(JSON.stringify(await f.json(server, bravoTranscript)).includes("BRAVO_READONLY_MARKER")).toBe(
      true,
    );
  } finally {
    await f.close();
  }
});

test("T02 activity resolves event, lifecycle and review anchors with proven edges and accounting", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha").ledger!;
    const b = f.workspace("bravo").ledger!;
    taskWithSession(a, selectedTask, { session: "lookup-only", status: "HANDED_OFF" });
    taskWithSession(a, "other-task", { session: "outside", start: 100 });
    taskWithSession(a, "unanchored");
    taskWithSession(b, selectedTask, { session: "bravo-only" });
    eventAnchor(a, selectedTask, "second-root");
    eventAnchor(a, selectedTask, "review-anchor", "quality");
    const fullUsage = tokens(80, 20, 0, 20, 0);
    const counted = tokenCount(4, fullUsage, fullUsage);
    const root = f.rollout("root-thread", [
      turn(1, "root-turn", "task_started"),
      row(1, "turn_context", { turn_id: "root-turn", model: "model-a", effort: "high" }),
      toolCall(2, "root-tool"),
      toolOutput(3, "root-tool", "tool done"),
      counted,
      counted,
      row(5, "response_item", { type: "reasoning", encrypted_content: "SYNTHETIC_TREE_CIPHER" }),
      turn(6, "root-turn", "task_complete"),
    ]);
    copyFileSync(root, f.rollout("mirror", [], { archived: true }));
    f.rollout("middle-thread", [turn(3, "middle-turn", "task_started")], {
      alias: "lookup-only",
      parent: "root-thread",
      role: "implementer",
    });
    f.rollout(
      "child-thread",
      [turn(3, "child-turn", "task_started"), turn(6, "child-turn", "turn_aborted")],
      {
        parent: "lookup-only",
        role: "executor",
      },
    );
    f.rollout("second-root", [tokenCount(3, tokens(0, 0, 0, 10, 0)), message(4, "assistant", "second tree")]);
    f.rollout("review-anchor", [message(4, "assistant", "review associated")], { parent: "second-root" });
    f.rollout("outside", [message(4, "assistant", "OUTSIDE_ANCHOR")], {
      parent: "root-thread",
      role: "implementer",
    });
    f.rollout("bravo-only", [message(4, "assistant", "BRAVO_ANCHOR")]);
    f.rollout("unrelated", [message(4, "assistant", "NAME_OR_ROLE_CANNOT_ANCHOR")], {
      file: "rollout-root-thread-unrelated.jsonl",
      role: "implementer",
    });
    f.registry();
    const server = await f.start();
    const tree = await f.json<SessionList>(server, list);
    expect(tree).toMatchObject({ task_id: selectedTask, source: "live" });
    const nodes = Object.fromEntries(tree.sessions.map((node) => [node.session_id, node]));
    expect(
      Object.fromEntries(
        tree.sessions.map(({ session_id, parent_session_id }) => [session_id, parent_session_id]),
      ),
    ).toEqual({
      "root-thread": null,
      "middle-thread": "root-thread",
      "child-thread": "middle-thread",
      "second-root": null,
      "review-anchor": "second-root",
    });
    expect(nodes["root-thread"]).toMatchObject({
      role: "main",
      model: "model-a",
      effort: "high",
      status: "completed",
      started_at: timestamp(0),
      ended_at: timestamp(6),
      duration_ms: 6000,
      turns: 1,
      tool_calls: 1,
      encrypted_count: 1,
      transcript_available: true,
      usage: {
        uncached_input_tokens: 60,
        cached_input_tokens: 20,
        output_tokens: 20,
        total_tokens: 100,
        cache_hit_rate: 0.25,
      },
    });
    expect(nodes["middle-thread"]).toMatchObject({
      role: "implementer",
      status: "running",
      ended_at: null,
      turns: 1,
    });
    expect(nodes["child-thread"]).toMatchObject({
      role: "executor",
      status: "aborted",
      ended_at: timestamp(6),
      turns: 1,
    });
    expect(nodes["review-anchor"].role).toBe("reviewer-quality");
    expect(nodes["second-root"].usage.cache_hit_rate).toBeNull();
    for (const id of Object.keys(nodes)) await f.json(server, page(id));
    for (const id of ["outside", "bravo-only", "unrelated"]) await f.json(server, page(id), 404);
    expect(
      (await f.json<SessionList>(server, sessionListPath("bravo", selectedTask))).sessions.map(
        (node) => node.session_id,
      ),
    ).toEqual(["bravo-only"]);
    const empty = await f.json<SessionList>(server, sessionListPath("alpha", "unanchored"));
    expect(empty.sessions).toEqual([]);
    expect(empty.warnings.join(" ")).toMatch(/anchor|锚/i);
  } finally {
    await f.close();
  }
});

test("T02 reports uncertain parent relationships without granting candidate membership", async () => {
  const f = sessionFixture();
  try {
    const ledger = f.workspace("alpha").ledger!;
    for (const [task, session] of [
      ["missing-parent", "orphan"],
      ["cycle", "cycle-a"],
      ["conflict", "conflicting"],
      ["ambiguity", "anchor-safe"],
    ])
      taskWithSession(ledger, task, { session });
    eventAnchor(ledger, "ambiguity", "alias-repeat");
    const privateText = "UNPROVEN_CANDIDATE_MARKER";
    f.rollout("orphan", [message(1, "user", "orphan kept")], { parent: "vanished" });
    f.rollout("cycle-a", [message(1, "user", "explicit cycle anchor")], { parent: "cycle-b" });
    f.rollout("cycle-b", [message(1, "user", privateText)], { parent: "cycle-a" });
    f.rollout("conflicting", [message(1, "user", "explicit conflict anchor")], { parent: "candidate-a" });
    f.rollout("conflicting", [message(1, "user", "explicit conflict anchor")], {
      parent: "candidate-b",
      archived: true,
    });
    for (const id of ["candidate-a", "candidate-b"]) f.rollout(id, [message(1, "user", privateText)]);
    for (const id of ["alias-a", "alias-b"])
      f.rollout(id, [message(1, "user", privateText)], { alias: "alias-repeat" });
    f.rollout("anchor-safe", [message(1, "user", "proof independent of alias")]);
    f.registry();
    const server = await f.start();
    for (const [task, proven, warning, denied] of [
      ["missing-parent", "orphan", /parent|父/i, ["vanished"]],
      ["cycle", "cycle-a", /cycle|环/i, ["cycle-b"]],
      ["conflict", "conflicting", /conflict|冲突/i, ["candidate-a", "candidate-b"]],
      ["ambiguity", "anchor-safe", /ambigu|alias|歧义|别名/i, ["alias-a", "alias-b"]],
    ] as const) {
      const result = await f.json<SessionList>(server, sessionListPath("alpha", task));
      expect(
        result.sessions.map(({ session_id, parent_session_id }) => [session_id, parent_session_id]),
      ).toEqual([[proven, null]]);
      expect(result.warnings.join(" ")).toMatch(warning);
      for (const id of denied) {
        const result = await f.json(server, transcriptPath("alpha", task, id), 404);
        noMarkers(JSON.stringify(result), [privateText, f.root]);
      }
    }
  } finally {
    await f.close();
  }
});

test("T02 uses only the selected Codex root and its archived sibling", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, selectedTask, { session: "selected-root" });
    const roots = [
      ["override", join(f.root, "override"), "OVERRIDE_ROOT"],
      ["codexHome", f.codexHome, "CODEX_HOME_ROOT"],
      ["default", f.defaultCodexHome, "DEFAULT_HOME_ROOT"],
    ] as const;
    for (const [mode, root, marker] of roots) {
      f.rollout("selected-root", [message(1, "user", marker)], { directory: join(root, "sessions") });
      f.rollout(`${mode}-child`, [message(1, "user", marker + "_ARCHIVE")], {
        directory: join(root, "archived_sessions"),
        parent: "selected-root",
      });
    }
    f.registry();
    for (const [mode, , marker] of roots) {
      const server = await f.start(mode);
      try {
        const nodes = await f.json<SessionList>(server, list);
        expect(nodes.sessions.map((node) => node.session_id).sort()).toEqual(
          [`${mode}-child`, "selected-root"].sort(),
        );
        const first = JSON.stringify(await f.json(server, page("selected-root")));
        const archived = JSON.stringify(await f.json(server, page(`${mode}-child`)));
        expect(first.includes(marker)).toBe(true);
        expect(archived.includes(marker + "_ARCHIVE")).toBe(true);
        noMarkers(
          first + archived,
          roots.filter(([other]) => other !== mode).map(([, , text]) => text),
        );
      } finally {
        await server.stop();
      }
    }
  } finally {
    await f.close();
  }
});

test("T03 terminal lists keep historic statistics and transcripts load only on demand", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    const summaries: string[] = [];
    const historicalNode = {
      session_id: "archived-id",
      role: "main",
      model: "historic-model",
      effort: "high",
      started_at: timestamp(1),
      ended_at: timestamp(5),
      tool_calls: 3,
      usage: { uncached_input_tokens: 60, cached_input_tokens: 20, output_tokens: 20, total_tokens: 100 },
    };
    for (const [id, state] of [
      ["closed-task", "CLOSED"],
      ["cancelled-task", "CANCELLED"],
    ]) {
      taskWithSession(a.ledger!, id, { status: state, end: 20 });
      summaries.push(
        f.summary(a.path, id, {
          schema_version: 1,
          task_id: id,
          status: state,
          sessions: [historicalNode, { ...historicalNode, session_id: id + "-missing" }],
        }),
      );
    }
    for (const id of ["without-summary", "invalid-summary", "wrong-identity", "empty-summary"]) {
      taskWithSession(a.ledger!, id, { status: "CLOSED", end: 20, session: id });
      f.rollout(id, [message(2, "user", "MUST_NOT_FALL_BACK_TO_LIVE")]);
    }
    summaries.push(f.summary(a.path, "invalid-summary", "{ malformed summary", true));
    summaries.push(
      f.summary(a.path, "wrong-identity", { task_id: "alien-task", sessions: [historicalNode] }),
    );
    summaries.push(f.summary(a.path, "empty-summary", { task_id: "empty-summary", sessions: [] }));
    f.rollout("archived-id", [message(2, "assistant", "HISTORIC_ARCHIVED_CONTENT")], { archived: true });
    const snapshots = summaries.map((path) => readFileSync(path));
    f.registry();
    const server = await f.start();
    const calibration = transcriptPath("alpha", "closed-task", "archived-id", { view: "raw" });
    await f.json(server, calibration);
    const activity = await server.probe();
    expect(
      activity.entries.some(({ operation }) => operation === "open"),
      "archive probe must observe a real rollout open",
    ).toBe(true);
    expect(
      activity.reads.some(({ bytes }) => bytes > 0),
      "archive probe must observe a real rollout read",
    ).toBe(true);
    for (const id of [
      "closed-task",
      "cancelled-task",
      "without-summary",
      "invalid-summary",
      "wrong-identity",
      "empty-summary",
    ]) {
      await f.json(server, sessionListPath("alpha", id));
    }
    const idle = await server.probe();
    expect(idle.entries.length).toBe(0);
    expect(idle.reads.length).toBe(0);
    for (const id of ["closed-task", "cancelled-task"]) {
      const route = sessionListPath("alpha", id);
      const tree = await f.json<SessionList>(server, route);
      expect(tree).toMatchObject({ task_id: id, source: "archive" });
      expect(tree.sessions.map(({ session_id }) => session_id).sort()).toEqual(
        ["archived-id", id + "-missing"].sort(),
      );
      for (const node of tree.sessions) {
        expect(node).toMatchObject({
          status: "archived",
          parent_session_id: null,
          turns: null,
          encrypted_count: null,
          transcript_available: null,
          role: "main",
          model: "historic-model",
          effort: "high",
          duration_ms: 4000,
          tool_calls: 3,
          usage: {
            uncached_input_tokens: 60,
            cached_input_tokens: 20,
            output_tokens: 20,
            total_tokens: 100,
            cache_hit_rate: 0.25,
          },
        });
      }
      expect(tree.warnings.length).toBeGreaterThan(0);
      const available = transcriptPath("alpha", id, "archived-id");
      expect(JSON.stringify(await f.json(server, available)).includes("HISTORIC_ARCHIVED_CONTENT")).toBe(
        true,
      );
      const missingId = id + "-missing";
      const missing = transcriptPath("alpha", id, missingId);
      const unavailable = await f.exchange(server, missing);
      expect(unavailable.status).not.toBe(500);
      expect(unavailable.body).toMatch(/unavailab|missing|找不到|不可用/i);
      expect((await f.json<SessionList>(server, route)).sessions.length).toBe(2);
      f.rollout(missingId, [message(2, "user", "HISTORIC_RECOVERED_CONTENT")], { archived: true });
      expect(JSON.stringify(await f.json(server, missing)).includes("HISTORIC_RECOVERED_CONTENT")).toBe(true);
    }
    for (const id of ["without-summary", "invalid-summary", "wrong-identity", "empty-summary"]) {
      const tree = await f.json<SessionList>(server, sessionListPath("alpha", id));
      expect(tree).toMatchObject({ task_id: id, source: "archive", sessions: [] });
      expect(tree.warnings.length).toBeGreaterThan(0);
      noMarkers(tree.warnings.join(" "), [f.root, "MUST_NOT_FALL_BACK_TO_LIVE"]);
    }
    expect(summaries.every((path, index) => readFileSync(path).equals(snapshots[index]))).toBe(true);
  } finally {
    await f.close();
  }
});

test("T04 transcript authorization binds membership and cursors to instance, task, session and file", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    const b = f.workspace("bravo");
    taskWithSession(a.ledger!, selectedTask, { session: "allowed" });
    taskWithSession(a.ledger!, "other-task", { session: "outside" });
    taskWithSession(b.ledger!, selectedTask, { session: "allowed" });
    // Both scopes explicitly share this ID. This is sufficient for rejecting a cross-instance cursor
    // independently of a missing session, even though no transcript lines are uniquely attributable.
    f.rollout("allowed", [
      message(1, "user", "AUTHORIZED_FIRST"),
      message(2, "assistant", "AUTHORIZED_SECOND"),
      message(3, "assistant", "AUTHORIZED_THIRD"),
    ]);
    const foreign = "UNAUTHORIZED_SCOPE_MARKER";
    const outside = f.rollout("outside", [message(1, "user", foreign), message(2, "assistant", foreign)]);
    f.rollout("arbitrary", [message(1, "user", foreign)]);
    f.rollout("second-session", [message(1, "user", "ANOTHER_AUTHORIZED_MARKER")], { parent: "allowed" });
    const original = f.rollout(
      "replaceable",
      [message(1, "user", "VISIBLE_BEFORE_REPLACEMENT"), message(2, "user", "PAGE_AFTER_FIRST")],
      { parent: "allowed" },
    );
    const originalBody = readFileSync(original);
    f.registry();
    const server = await f.start();
    for (const view of ["structured", "raw"]) {
      const first = await f.json<Transcript>(server, page("allowed", { view, q: "AUTHORIZED_", limit: "1" }));
      expect(JSON.stringify(first.items).includes("AUTHORIZED_FIRST")).toBe(true);
      expect(first.next_cursor).toBeTruthy();
      const cursor = first.next_cursor!;
      expect(
        JSON.stringify(
          await f.json(server, page("allowed", { view, q: "AUTHORIZED_", limit: "1", cursor })),
        ).includes("AUTHORIZED_SECOND"),
      ).toBe(true);
      const errors: string[] = [];
      for (const id of ["outside", "arbitrary", "absent-session"]) {
        const denied = await f.exchange(server, page(id, { view }));
        expect(denied.status).toBe(404);
        noMarkers(denied.body, [f.root, foreign, id]);
        errors.push(denied.body);
      }
      expect(new Set(errors).size).toBe(1);
      await f.json(server, page("../outside", { view }), 400);
      for (const [instance, task, id] of [
        ["alpha", selectedTask, "second-session"],
        ["alpha", "other-task", "outside"],
        ["bravo", selectedTask, "allowed"],
      ]) {
        const route = transcriptPath(instance, task, id, { view, q: "AUTHORIZED_", limit: "1", cursor });
        const denied = await f.exchange(server, route);
        expect(denied.status).toBe(400);
        expect(JSON.parse(denied.body)).toMatchObject({
          error: {
            code: expect.any(String),
            message: expect.stringMatching(/cursor|page|游标|首页/i),
            retryable: expect.any(Boolean),
          },
        });
        noMarkers(denied.body, [foreign, f.root, cursor]);
      }

      const options = { view, q: "VISIBLE_BEFORE_REPLACEMENT", limit: "1" };
      const before = await f.json<Transcript>(server, page("replaceable", { view, limit: "1" }));
      expect(before.next_cursor).toBeTruthy();
      expect((await f.json<Transcript>(server, page("replaceable", options))).items.length).toBe(1);
      const replacement = original + ".replacement";
      copyFileSync(outside, replacement);
      renameSync(replacement, original);
      await rejectReplacement(f, server, "replaceable", view, before.next_cursor!, foreign);

      unlinkSync(original);
      const linkedFile = join(f.root, "linked-outside-codex.jsonl");
      writeFixtureFile(
        linkedFile,
        rolloutBody("replaceable", [message(1, "user", foreign)], { parent: "allowed" }),
      );
      symlinkSync(linkedFile, original);
      await rejectReplacement(f, server, "replaceable", view, before.next_cursor!, foreign);
      unlinkSync(original);
      writeFixtureFile(original, originalBody);
      const liveDirectory = join(f.sessions, "2026");
      const savedDirectory = join(f.root, "offline-year");
      renameSync(liveDirectory, savedDirectory);
      symlinkSync(savedDirectory, liveDirectory);
      await rejectReplacement(f, server, "replaceable", view, before.next_cursor!, foreign);
      unlinkSync(liveDirectory);
      renameSync(savedDirectory, liveDirectory);
    }
  } finally {
    await f.close();
  }
});

async function rejectReplacement(
  f: ReturnType<typeof sessionFixture>,
  server: { port: number },
  id: string,
  view: string,
  cursor: string,
  foreign: string,
) {
  const queries: Record<string, string>[] = [
    { view, limit: "1", cursor },
    { view, limit: "1" },
  ];
  for (const args of queries) {
    const denied = await f.exchange(server, page(id, args));
    expect([200, 400, 404, 409].includes(denied.status)).toBe(true);
    const body = JSON.parse(denied.body);
    if (denied.status === 200) expect(body.items).toEqual([]);
    else expect(body.error.message).toEqual(expect.any(String));
    noMarkers(denied.body, [foreign, f.root, "VISIBLE_BEFORE_REPLACEMENT", "PAGE_AFTER_FIRST"]);
  }
}

test("T04 shared sessions show only records attributable to a single task window", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    const ledger = a.ledger!;
    taskWithSession(ledger, "first-window", { session: "shared", start: 2, end: 8, status: "CLOSED" });
    taskWithSession(ledger, "second-window", { session: "shared", start: 5, end: 11, status: "CLOSED" });
    for (const task of ["first-window", "second-window"]) {
      f.summary(a.path, task, {
        task_id: task,
        status: "CLOSED",
        shared_session: true,
        sessions: [{ session_id: "shared", role: "main", started_at: timestamp(0), ended_at: timestamp(13) }],
      });
    }
    const markers = ["OUT_BEFORE", "ONLY_FIRST", "AMBIGUOUS_OVERLAP", "ONLY_SECOND", "OUT_AFTER"];
    f.rollout(
      "shared",
      markers.map((text, index) => message(1 + index * 3, "user", text)),
    );
    f.registry();
    const server = await f.start();
    for (const [task, wanted] of [
      ["first-window", "ONLY_FIRST"],
      ["second-window", "ONLY_SECOND"],
    ]) {
      for (const view of ["structured", "raw"]) {
        const route = (params: Record<string, string> = {}) =>
          transcriptPath("alpha", task, "shared", { view, ...params });
        const result = await f.json<Transcript>(server, route());
        const visible = JSON.stringify(result.items);
        expect(markers.filter((marker) => visible.includes(marker))).toEqual([wanted]);
        for (const hidden of markers.filter((marker) => marker !== wanted)) {
          expect((await f.json<Transcript>(server, route({ q: hidden }))).items).toEqual([]);
        }
        if (view === "structured") expect(result.warnings?.length).toBeGreaterThan(0);
      }
    }
  } finally {
    await f.close();
  }
});

test("T04 redacts every view before searching or truncating and isolates nested ciphertext", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, selectedTask, { session: "private-test" });
    const secrets = [
      "SYNTH_MODEL_SECRET_KEY",
      "SYNTH_EFFORT_SECRET_KEY",
      "SYNTH_MESSAGE_SECRET_KEY",
      "SYNTH_TOOL_ARG_SECRET_KEY",
      "SYNTH_TOOL_OUTPUT_SECRET_KEY",
      "SYNTH_NESTED_CIPHERTEXT",
      "SYNTH_TRUNCATION_SECRET_KEY",
      "SYNTH_MALFORMED_SECRET_KEY",
    ];
    const deny = [...secrets, ...secrets.map((secret) => secret.slice(0, 16)), f.root];
    const privateFile = f.rollout("private-test", [
      turn(1, "secret-turn", "task_started"),
      row(2, "turn_context", {
        turn_id: "secret-turn",
        model: `model-visible API_TOKEN=${secrets[0]}`,
        effort: `effort-visible API_TOKEN=${secrets[1]}`,
      }),
      message(3, "user", `VisibleNeedle user context API_TOKEN=${secrets[2]}`),
      toolCall(
        4,
        "private-call",
        JSON.stringify({ context: "tool parameter visible", password: secrets[3] }),
      ),
      toolOutput(5, "private-call", JSON.stringify({ context: "tool output visible", password: secrets[4] })),
      row(6, "response_item", { type: "reasoning", item: [{ inner: { encrypted_content: secrets[5] } }] }),
      message(7, "assistant", `before-large API_TOKEN=${secrets[6] + "x".repeat(32 * 1024)}`),
      `{"type":"event_msg","payload":{"password":"${secrets[7]}"`,
      message(8, "assistant", "TailAfterMalformed VisibleNeedle"),
    ]);
    f.registry();
    const server = await f.start();
    const tree = await f.exchange(server, list);
    expect(tree.status).toBe(200);
    noMarkers(tree.body, deny);
    expect(tree.body.includes("model-visible")).toBe(true);
    expect(tree.body.includes("effort-visible")).toBe(true);

    for (const view of ["structured", "raw"]) {
      const results = await readPages(f, server, "private-test", { view, limit: "1" }, deny);
      const body = JSON.stringify(results);
      for (const marker of [
        "VisibleNeedle",
        "tool parameter visible",
        "tool output visible",
        "TailAfterMalformed",
      ]) {
        expect(body.includes(marker), marker).toBe(true);
      }
      if (view === "structured") expect(results.every((result) => result.total_encrypted === 1)).toBe(true);
      for (const q of secrets) {
        const result = await f.json<Transcript>(server, page("private-test", { view, q }));
        expect(result.items.length).toBe(0);
        noMarkers(JSON.stringify(result), deny);
      }
      const found = await f.json<Transcript>(server, page("private-test", { view, q: "vISIBLENEEDLE" }));
      expect(found.items.length).toBe(2);
      const invalid = await f.exchange(server, page("private-test", { view, cursor: secrets[2] }));
      expect(invalid.status).toBe(400);
      noMarkers(invalid.body, deny);
    }
    const stream = await subscribe(f.address(server), "alpha", undefined, selectedTask);
    try {
      await stream.next("snapshot.required");
      appendFileSync(privateFile, encodeRecord(turn(9, "secret-turn", "task_complete")));
      const until = Date.now() + 8000;
      while (Date.now() < until && !stream.frames.some(({ event }) => event === "session.activity")) {
        await Bun.sleep(15);
      }
      expect(
        stream.frames.some(
          ({ event, data }) => event === "session.activity" && data.session_id === "private-test",
        ),
      ).toBe(true);
      noMarkers(stream.frames.map(({ raw }) => raw).join("\n"), [
        ...deny,
        "VisibleNeedle",
        "tool parameter visible",
        "tool output visible",
      ]);
    } finally {
      await stream.close();
    }
    noMarkers(await server.stop(), deny);
  } finally {
    await f.close();
  }
}, 20_000);

async function readPages(
  f: ReturnType<typeof sessionFixture>,
  server: { port: number },
  session: string,
  params: Record<string, string>,
  deny: string[] = [],
) {
  const results: Transcript[] = [];
  const cursors = new Set<string>();
  let cursor: string | null = null;
  do {
    const route = page(session, cursor === null ? params : { ...params, cursor });
    const result = await f.json<Transcript>(server, route);
    noMarkers(JSON.stringify(result), deny);
    results.push(result);
    cursor = result.next_cursor;
    if (cursor !== null) {
      expect(typeof cursor).toBe("string");
      expect(cursors.has(cursor), "pagination cursor repeated").toBe(false);
      cursors.add(cursor);
      expect(cursors.size, "fixture exceeded its expected number of pages").toBeLessThan(110);
    }
  } while (cursor !== null);
  return results;
}

test("T05 structured and raw paginate after filtering, including failures and encrypted counts", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, selectedTask, { session: "paging" });
    const conversation = [
      turn(1, "turn-one", "task_started"),
      message(2, "user", "QUESTION_ONE SEARCH_NONCONTIGUOUS"),
      message(3, "assistant", "ANSWER_ONE"),
      toolCall(4, "success", '{"mode":"TOOL_ARGUMENT_ONE"}'),
      toolOutput(5, "success", "TOOL_OUTPUT_ONE"),
      turn(6, "turn-one", "task_complete"),
      turn(7, "turn-two", "task_started"),
      message(8, "user", "QUESTION_TWO"),
      toolCall(9, "failure", '{"mode":"TOOL_ARGUMENT_TWO"}'),
      toolOutput(10, "failure", "TOOL_OUTPUT_TWO failed", true),
      row(11, "response_item", { type: "reasoning", encrypted_content: "PAGINATION_CIPHERTEXT" }),
      message(12, "assistant", "ANSWER_TWO SEARCH_NONCONTIGUOUS"),
      turn(13, "turn-two", "turn_aborted"),
    ];
    const extras = Array.from({ length: 33 }, (_, index) =>
      message(14 + index, "assistant", `EXTRA_${index.toString().padStart(2, "0")}`),
    );
    f.rollout("paging", [...conversation, ...extras]);
    f.registry();
    const server = await f.start();
    const defaultPage = await f.json<Transcript>(server, page("paging"));
    expect(defaultPage.items.length).toBe(30);
    const explicit = await f.json<Transcript>(
      server,
      page("paging", { view: "structured", kind: "all", limit: "30" }),
    );
    expect(explicit.items).toEqual(defaultPage.items);
    expect(explicit.total_encrypted).toBe(defaultPage.total_encrypted);
    expect(explicit.next_cursor).toBeTruthy();

    const orderedMarkers = [
      "QUESTION_ONE",
      "ANSWER_ONE",
      "TOOL_ARGUMENT_ONE",
      "TOOL_OUTPUT_ONE",
      "QUESTION_TWO",
      "TOOL_ARGUMENT_TWO",
      "TOOL_OUTPUT_TWO",
      "ANSWER_TWO",
      ...extras.map((_, index) => `EXTRA_${index.toString().padStart(2, "0")}`),
    ];
    for (const view of ["structured", "raw"]) {
      const all = await readPages(f, server, "paging", { view, limit: "3" }, ["PAGINATION_CIPHERTEXT"]);
      expect(all.at(-1)?.next_cursor).toBeNull();
      const items = all.flatMap((result) => result.items);
      const markers = items.flatMap((item) =>
        orderedMarkers.filter((marker) => JSON.stringify(item).includes(marker)),
      );
      expect(markers).toEqual(orderedMarkers);
      const lineNumbers = items.map(({ ordinal, line }) => ordinal ?? line);
      expect(lineNumbers.every((line) => Number.isInteger(line))).toBe(true);
      expect(new Set(lineNumbers).size).toBe(items.length);
      expect([...lineNumbers].sort((a, b) => a! - b!)).toEqual(lineNumbers);
      if (view === "raw") {
        const firstMessage = items.find((item) => JSON.stringify(item).includes("QUESTION_ONE"));
        expect(firstMessage).toMatchObject({
          line: expect.any(Number),
          ts: timestamp(2),
          type: "response_item",
          truncated: false,
        });
        expect(JSON.stringify(firstMessage?.payload).includes("QUESTION_ONE")).toBe(true);
      } else {
        expect(all.every((result) => result.total_encrypted === 1)).toBe(true);
        expect(items.find((item) => item.text?.includes("QUESTION_ONE"))).toMatchObject({
          kind: "user_message",
          turn_index: expect.any(Number),
          ts: timestamp(2),
          text: "QUESTION_ONE SEARCH_NONCONTIGUOUS",
        });
        const messages = await f.json<Transcript>(server, page("paging", { kind: "messages", limit: "100" }));
        expect(messages.items.slice(0, 4).map(({ kind }) => kind)).toEqual([
          "user_message",
          "agent_message",
          "user_message",
          "agent_message",
        ]);
        expect(messages.items[0].turn_index).toBe(messages.items[1].turn_index);
        expect(messages.items[2].turn_index).toBe(messages.items[3].turn_index);
        expect(messages.items[0].turn_index).not.toBe(messages.items[2].turn_index);
        expect(messages.items.length).toBe(37);
        const tools = await f.json<Transcript>(server, page("paging", { kind: "tools" }));
        expect(tools.items.map(({ kind, tool_name, failed }) => [kind, tool_name, failed])).toEqual([
          ["tool_call", "shell", false],
          ["tool_call", "shell", true],
        ]);
        expect(JSON.stringify(tools.items[0].arguments).includes("TOOL_ARGUMENT_ONE")).toBe(true);
        expect(JSON.stringify(tools.items[0].output).includes("TOOL_OUTPUT_ONE")).toBe(true);
        const errors = await f.json<Transcript>(server, page("paging", { kind: "errors" }));
        expect(errors.items.map(({ kind }) => kind)).toEqual(["tool_call", "lifecycle"]);
        expect(errors.items[0].failed).toBe(true);
      }
      const matching = await readPages(f, server, "paging", { view, limit: "1", q: "search_noncontiguous" });
      expect(matching.map((result) => result.items.length)).toEqual([1, 1]);
      expect(JSON.stringify(matching[0].items[0]).includes("QUESTION_ONE")).toBe(true);
      expect(JSON.stringify(matching[1].items[0]).includes("ANSWER_TWO")).toBe(true);
      expect(matching[1].next_cursor).toBeNull();
      const empty = await f.json<Transcript>(server, page("paging", { view, q: "zero-matches" }));
      expect(empty).toMatchObject({ items: [], next_cursor: null });
      expect((await f.json<Transcript>(server, page("paging", { view, limit: "1" }))).items.length).toBe(1);
      expect(
        (await f.json<Transcript>(server, page("paging", { view, limit: "100" }))).next_cursor,
      ).toBeNull();
    }
    const invalidQueries: Record<string, string>[] = [
      { limit: "0" },
      { limit: "101" },
      { limit: "1.5" },
      { view: "bogus" },
      { kind: "bogus" },
      { q: "μ".repeat(257) },
      { cursor: "x".repeat(2049) },
    ];
    for (const params of invalidQueries) {
      const request = await f.json(server, page("paging", params), 400);
      expect(request).toEqual({
        error: { code: expect.any(String), message: expect.any(String), retryable: expect.any(Boolean) },
      });
    }
    expect((await f.json<Transcript>(server, page("paging", { q: "μ".repeat(256) }))).items).toEqual([]);
    for (const [instance, task] of [
      ["unknown", selectedTask],
      ["alpha", "unknown-task"],
    ]) {
      await f.json(server, transcriptPath(instance, task, "paging"), 404);
    }
  } finally {
    await f.close();
  }
});

test("T06 active JSONL reads appended UTF-8 bytes once and rebuilds after truncate or replacement", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, selectedTask, { session: "incremental" });
    const path = f.rollout("incremental", [
      turn(1, "warm-turn", "task_started"),
      message(2, "user", "ORIGINAL_CONTENT"),
      toolCall(3, "warm-tool"),
      toolOutput(4, "warm-tool", "first tool"),
      turn(5, "warm-turn", "task_complete"),
      turn(6, "append-turn", "task_started"),
    ]);
    f.registry();
    const server = await f.start();
    const stats = async () => (await f.json<SessionList>(server, list)).sessions[0];
    expect(await stats()).toMatchObject({ turns: 2, tool_calls: 1 });
    const baseline = (await server.probe()).reads.filter((read) => read.path === path && read.bytes > 0);
    expect(
      baseline.some((read) => read.position === 0),
      "fixture must observe a real read before assertions",
    ).toBe(true);
    const cursorOptions = { view: "structured", limit: "1" };
    const pageBefore = await f.json<Transcript>(server, page("incremental", cursorOptions));
    expect(pageBefore.next_cursor).toBeTruthy();
    await server.probe();

    const prefixSize = statSync(path).size;
    const increment = Buffer.from(encodeRecord(message(7, "assistant", "AFTER_APPEND_雪")));
    const split = increment.indexOf(Buffer.from("雪")) + 1;
    const segments = [increment.subarray(0, split), increment.subarray(split, -1), increment.subarray(-1)];
    let expectedOffset = prefixSize;
    for (const segment of segments) {
      appendFileSync(path, segment);
      expect(await stats()).toMatchObject({ turns: 2, tool_calls: 1 });
      const reads = (await server.probe()).reads.filter((read) => read.path === path && read.bytes > 0);
      expect(reads.length).toBeGreaterThan(0);
      expect(Math.min(...reads.map(({ position }) => position))).toBe(expectedOffset);
      expect(reads.reduce((sum, read) => sum + read.bytes, 0)).toBe(segment.length);
      expectedOffset += segment.length;
      const matches = await f.json<Transcript>(server, page("incremental", { q: "AFTER_APPEND_雪" }));
      expect(matches.items.map(({ text }) => text)).toEqual(
        segment === segments.at(-1) ? ["AFTER_APPEND_雪"] : [],
      );
      await server.probe();
    }
    appendFileSync(
      path,
      encodeRecord(toolCall(8, "append-tool")) + encodeRecord(toolOutput(9, "append-tool", "new tool")),
    );
    expect(await stats()).toMatchObject({ turns: 2, tool_calls: 2 });
    expect(await stats()).toMatchObject({ turns: 2, tool_calls: 2 });
    await server.probe();

    const firstInode = statSync(path).ino;
    writeFixtureFile(
      path,
      rolloutBody("incremental", [
        message(1, "user", "AFTER_TRUNCATE"),
        message(2, "assistant", "TRUNCATED_NEW_SECOND"),
      ]),
    );
    expect(statSync(path).ino).toBe(firstInode);
    expect(await stats()).toMatchObject({ turns: 0, tool_calls: 0 });
    const truncatedRead = (await server.probe()).reads.filter((read) => read.path === path && read.bytes > 0);
    expect(truncatedRead.some(({ position }) => position === 0)).toBe(true);
    const stale = await f.exchange(
      server,
      page("incremental", { ...cursorOptions, cursor: pageBefore.next_cursor! }),
    );
    expect([400, 409].includes(stale.status)).toBe(true);
    expect(stale.body).toMatch(/cursor|page|游标|首页/i);
    noMarkers(stale.body, ["ORIGINAL_CONTENT", "AFTER_APPEND_", f.root]);
    const afterTruncate = await f.json<Transcript>(server, page("incremental", { kind: "messages" }));
    expect(afterTruncate.items.map(({ text }) => text)).toEqual(["AFTER_TRUNCATE", "TRUNCATED_NEW_SECOND"]);
    const firstNewPage = await f.json<Transcript>(
      server,
      page("incremental", { ...cursorOptions, kind: "messages" }),
    );
    expect(firstNewPage.next_cursor).toBeTruthy();

    const replacement = path + ".next";
    writeFixtureFile(
      replacement,
      rolloutBody("incremental", [
        turn(1, "new-turn", "task_started"),
        message(2, "user", "AFTER_REPLACEMENT"),
        toolCall(3, "new-tool"),
        toolOutput(4, "new-tool", "new output"),
      ]),
    );
    renameSync(replacement, path);
    expect(statSync(path).ino).not.toBe(firstInode);
    await server.probe();
    expect(await stats()).toMatchObject({ turns: 1, tool_calls: 1 });
    const replacedRead = (await server.probe()).reads.filter((read) => read.path === path && read.bytes > 0);
    expect(replacedRead.some(({ position }) => position === 0)).toBe(true);
    const replacedCursor = await f.exchange(
      server,
      page("incremental", {
        ...cursorOptions,
        kind: "messages",
        cursor: firstNewPage.next_cursor!,
      }),
    );
    expect([400, 409].includes(replacedCursor.status)).toBe(true);
    expect(replacedCursor.body).toMatch(/cursor|page|游标|首页/i);
    noMarkers(replacedCursor.body, ["TRUNCATED_NEW_SECOND", "AFTER_REPLACEMENT", f.root]);
    const afterReplace = await f.json<Transcript>(server, page("incremental", { kind: "messages" }));
    expect(afterReplace.items.map(({ text }) => text)).toEqual(["AFTER_REPLACEMENT"]);
  } finally {
    await f.close();
  }
});

test("T06 multi-megabyte transcripts bound read blocks, allocations, individual items and pages", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    taskWithSession(a.ledger!, selectedTask, { session: "oversized" });
    const fieldLimit = 8 * 1024;
    const recordLimit = 256 * 1024;
    const oversize = "\u03bc".repeat(80 * 1024);
    const records = [
      turn(1, "size-turn", "task_started"),
      message(2, "user", "x".repeat(fieldLimit - 2)),
      message(3, "assistant", "x".repeat(fieldLimit - 1)),
      message(4, "assistant", "BIG_ENTRY " + oversize),
      toolCall(5, "big-tool", JSON.stringify({ body: "BIG_ARGUMENT " + "a".repeat(48 * 1024) })),
      toolOutput(6, "big-tool", "BIG_OUTPUT " + "o".repeat(48 * 1024)),
      row(7, "response_item", {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "GIANT_RECORD " + "z".repeat(recordLimit + 11) }],
      }),
      ...Array.from({ length: 135 }, (_, i) =>
        message(8 + i, "assistant", "LARGE_PAGE_RECORD " + i + " " + "n".repeat(25 * 1024)),
      ),
      message(150, "assistant", "VISIBLE_AFTER_LARGE_RECORDS"),
    ];
    const path = f.rollout("oversized", records);
    const original = readFileSync(path);
    expect(original.byteLength).toBeGreaterThan(3 * 1024 * 1024);
    f.registry();
    const server = await f.start();
    const all = await f.json<Transcript>(server, page("oversized", { view: "structured", limit: "10" }));
    const texts = all.items.filter(({ kind }) => kind === "user_message" || kind === "agent_message");
    expect(texts[0].truncated).toBeFalsy();
    expect(Buffer.byteLength(JSON.stringify(texts[0].text))).toBe(fieldLimit);
    expect(texts[1].truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(texts[1].text))).toBeLessThanOrEqual(fieldLimit);
    const tool = all.items.find(({ kind }) => kind === "tool_call")!;
    expect(tool.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(tool.arguments))).toBeLessThanOrEqual(fieldLimit);
    expect(Buffer.byteLength(JSON.stringify(tool.output))).toBeLessThanOrEqual(fieldLimit);
    for (const view of ["structured", "raw"]) {
      const large = await f.json<Transcript>(server, page("oversized", { view, q: "BIG_ENTRY" }));
      expect(large.items.length).toBe(1);
      expect(large.items[0].truncated).toBe(true);
      expect(Buffer.byteLength(JSON.stringify(large.items[0]))).toBeLessThanOrEqual(24 * 1024);
      const tail = await f.json<Transcript>(
        server,
        page("oversized", { view, q: "visible_after_large_records" }),
      );
      expect(tail.items.length).toBe(1);
      expect(tail.items[0].truncated).toBeFalsy();
      const largePage = await f.exchange(
        server,
        page("oversized", { view, q: "LARGE_PAGE_RECORD", limit: "100" }),
      );
      expect(largePage.status).toBe(200);
      expect(Buffer.byteLength(largePage.body)).toBeLessThanOrEqual(1024 * 1024);
      const value: Transcript = JSON.parse(largePage.body);
      expect(value.items.length).toBeGreaterThan(0);
      expect(value.next_cursor).toBeTruthy();
      for (const entry of value.items) {
        expect(entry.truncated).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(entry))).toBeLessThanOrEqual(24 * 1024);
      }
    }
    const probe = await server.probe();
    const reads = probe.reads.filter((read) => read.path === path && read.bytes > 0);
    expect(reads.length).toBeGreaterThan(1);
    expect(Math.max(...reads.map((read) => read.requested))).toBeLessThanOrEqual(64 * 1024);
    expect(probe.largestBuffer).toBeGreaterThan(0);
    expect(probe.largestBuffer).toBeLessThanOrEqual(recordLimit);
    expect(probe.entries.some(({ operation, path: name }) => operation === "readFile" && name === path)).toBe(
      false,
    );
    expect(readFileSync(path).equals(original)).toBe(true);
  } finally {
    await f.close();
  }
});

const encrypted = (at: number, marker = "SYNTHETIC_REASONING_CIPHERTEXT") =>
  row(at, "response_item", { type: "reasoning", encrypted_content: marker });

const sessionItems = (result: Transcript) =>
  result.items.map(({ line, kind, reasoning_count }) => [line, kind, reasoning_count]);

test("S01 and S04 attach reasoning before structured pagination and filtering", async () => {
  const f = sessionFixture();
  try {
    taskWithSession(f.workspace("alpha").ledger!, selectedTask, { session: "reasoning-paging", start: 1 });
    const id = "reasoning-paging";
    const cipher = "SYNTHETIC_REASONING_CIPHERTEXT";
    const conversation = [
      turn(1, "reasoning-turn", "task_started"),
      message(2, "user", "Question"),
      encrypted(3),
      tokenCount(4, tokens(80, 20, 0, 20, 0)),
      row(5, "response_item", {
        type: "reasoning",
        encrypted_content: cipher,
        nested: { type: "encrypted", encrypted_content: cipher },
      }),
      toolCall(6, "tool", '{"mode":"TOOL_QUERY"}'),
      toolOutput(7, "tool", "Paired failure output", true),
      encrypted(8),
      message(9, "assistant", "FIRST_ANSWER"),
      encrypted(10),
    ];
    const file = f.rollout(id, conversation);
    f.registry();
    const server = await f.start();
    const options = { limit: "1" };
    const pages = await readPages(f, server, id, options, [cipher]);
    expect(pages.map((result) => result.items.length)).toEqual([1, 1, 1, 1]);
    expect(pages.every((result) => result.total_encrypted === 4)).toBe(true);
    expect(pages.at(-1)?.next_cursor).toBeNull();
    const all = { items: pages.flatMap((result) => result.items), next_cursor: null };
    expect(sessionItems(all)).toEqual([
      [2, "lifecycle", undefined],
      [3, "user_message", undefined],
      [7, "tool_call", 2],
      [10, "agent_message", 1],
    ]);
    expect(all.items[0]).not.toHaveProperty("reasoning_count");
    expect(all.items[1]).not.toHaveProperty("reasoning_count");
    const paired = all.items[2];
    expect(paired).toMatchObject({
      arguments: '{"mode":"TOOL_QUERY"}',
      output: "Paired failure output",
      failed: true,
    });
    for (const index of [2, 1, 0]) {
      const cursor = pages[index - 1]?.next_cursor;
      const replay = await f.json<Transcript>(server, page(id, cursor ? { ...options, cursor } : options));
      expect(replay.items).toEqual(pages[index].items);
    }

    writeFixtureFile(
      file + ".next",
      rolloutBody(id, [
        ...conversation.slice(0, -1),
        message(10, "assistant", "SECOND_ANSWER"),
        row(11, "event_msg", { type: "task_failed", message: "Failed lifecycle" }),
        encrypted(12),
      ]),
    );
    renameSync(file + ".next", file);
    const messages = await f.json<Transcript>(server, page(id, { kind: "messages" }));
    expect(sessionItems(messages)).toEqual([
      [3, "user_message", undefined],
      [10, "agent_message", 1],
      [11, "agent_message", undefined],
    ]);
    const second = await f.json<Transcript>(server, page(id, { q: "SECOND_ANSWER" }));
    expect(second.items).toEqual(messages.items.slice(-1));
    expect(second.items[0]).not.toHaveProperty("reasoning_count");
    expect((await f.json<Transcript>(server, page(id, { kind: "tools", q: "TOOL_QUERY" }))).items).toEqual([
      paired,
    ]);
    expect((await f.json<Transcript>(server, page(id, { kind: "errors" }))).items).toEqual([
      paired,
      expect.objectContaining({ line: 12, kind: "lifecycle", text: "Failed lifecycle" }),
    ]);
    expect(await f.json<Transcript>(server, page(id, { q: "NO_SUCH_RESULT" }))).toMatchObject({
      items: [],
      next_cursor: null,
      total_encrypted: 4,
    });
  } finally {
    await f.close();
  }
});

test("S02 cuts reasoning at each visible boundary and recomputes an appended tail on refresh", async () => {
  const f = sessionFixture();
  try {
    const ledger = f.workspace("alpha").ledger!;
    const boundaries = [
      message(3, "user", "question"),
      ...["warning", "task_started", "turn_started", "task_complete", "turn_aborted", "task_failed"].map(
        (type) => row(3, "event_msg", { type, turn_id: "boundary" }),
      ),
    ];
    for (const [index, boundary] of boundaries.entries()) {
      const id = `reasoning-boundary-${index}`;
      taskWithSession(ledger, id, { session: id, start: 1 });
      f.rollout(id, [
        turn(1, "first", "task_started"),
        encrypted(2),
        boundary,
        message(4, "assistant", "Result after boundary"),
      ]);
    }
    const id = "reasoning-before-turn";
    taskWithSession(ledger, selectedTask, { session: id, start: 1 });
    const file = f.rollout(id, [
      encrypted(1),
      message(2, "assistant", "Result without a turn"),
      encrypted(3),
      turn(4, "first", "task_started"),
      toolCall(5, "without-count"),
      encrypted(6),
    ]);
    f.registry();
    const server = await f.start();
    for (const [index] of boundaries.entries()) {
      const id = `reasoning-boundary-${index}`;
      const result = await f.json<Transcript>(server, transcriptPath("alpha", id, id));
      expect(result.total_encrypted).toBe(1);
      expect(result.items.map(({ line }) => line)).toEqual([2, 4, 5]);
      expect(result.items[2].kind).toBe("agent_message");
      for (const item of result.items) expect(item).not.toHaveProperty("reasoning_count");
    }
    const initial = await f.json<Transcript>(server, page(id));
    expect(initial.total_encrypted).toBe(3);
    expect(initial.next_cursor).toBeNull();
    expect(sessionItems(initial)).toEqual([
      [3, "agent_message", 1],
      [5, "lifecycle", undefined],
      [6, "tool_call", undefined],
    ]);
    expect(initial.items[0].turn_index).toBeNull();
    appendFileSync(file, encodeRecord(message(7, "assistant", "Appended result")));
    const refreshed = await f.json<Transcript>(server, page(id));
    expect(refreshed.total_encrypted).toBe(3);
    expect(refreshed.items.slice(0, -1)).toEqual(initial.items);
    expect(refreshed.items.at(-1)).toMatchObject({
      line: 8,
      kind: "agent_message",
      text: "Appended result",
      reasoning_count: 1,
    });
  } finally {
    await f.close();
  }
});

test("S03 preserves reasoning within task ownership and invalidates cursors on replacement", async () => {
  const f = sessionFixture();
  try {
    const a = f.workspace("alpha");
    const id = "reasoning-shared";
    for (const [task, start, end] of [
      ["reasoning-first", 2, 20],
      ["reasoning-overlap", 5, 7],
      ["reasoning-second", 14, 24],
    ] as const) {
      taskWithSession(a.ledger!, task, { session: id, start, end, status: "CLOSED" });
      f.summary(a.path, task, {
        task_id: task,
        status: "CLOSED",
        shared_session: true,
        sessions: [{ session_id: id, role: "main", started_at: timestamp(0), ended_at: timestamp(25) }],
      });
    }
    taskWithSession(a.ledger!, "reasoning-unrelated", { start: 26 });
    const markers = ["FIRST_CIPHER", "EXCLUDED_CIPHER", "SECOND_CIPHER", "EXCLUDED_RESULT"];
    const file = f.rollout(id, [
      turn(2, "shared-turn", "task_started"),
      encrypted(2.5, markers[0]),
      message(3, "assistant", "FIRST_LOCAL_RESULT"),
      encrypted(4, markers[0]),
      encrypted(5, markers[1]),
      message(6, "assistant", markers[3]),
      message(8, "assistant", "FIRST_AFTER_GAP"),
      encrypted(13, markers[0]),
      toolCall(21, "first-after-switch"),
      encrypted(22, markers[2]),
      message(23, "assistant", "SECOND_LOCAL_RESULT"),
    ]);
    f.registry();
    const server = await f.start();
    const first = (params?: Record<string, string>) => transcriptPath("alpha", "reasoning-first", id, params);
    const second = transcriptPath("alpha", "reasoning-second", id);
    const firstBody = await f.json<Transcript>(server, first());
    expect(sessionItems(firstBody)).toEqual([
      [2, "lifecycle", undefined],
      [4, "agent_message", 1],
      [8, "agent_message", undefined],
    ]);
    expect(firstBody.total_encrypted).toBe(3);
    noMarkers(JSON.stringify(firstBody), [...markers, "SECOND_LOCAL_RESULT", "first-after-switch"]);
    const secondBody = await f.json<Transcript>(server, second);
    expect(sessionItems(secondBody)).toEqual([
      [10, "tool_call", undefined],
      [12, "agent_message", 1],
    ]);
    expect(secondBody.total_encrypted).toBe(1);
    noMarkers(JSON.stringify(secondBody), [...markers, "FIRST_LOCAL_RESULT", "FIRST_AFTER_GAP"]);
    const denied = await f.exchange(server, transcriptPath("alpha", "reasoning-unrelated", id));
    expect(denied.status).toBe(404);
    noMarkers(denied.body, [f.root, ...markers]);

    const head = await f.json<Transcript>(server, first({ limit: "1" }));
    expect(head.next_cursor).toBeTruthy();
    writeFixtureFile(
      file + ".replacement",
      rolloutBody(id, [encrypted(2), message(3, "assistant", "REPLACEMENT_RESULT")]),
    );
    renameSync(file + ".replacement", file);
    const stale = await f.exchange(server, first({ limit: "1", cursor: head.next_cursor! }));
    expect(stale.status).toBe(400);
    expect(stale.headers["x-forge-error-scope"]).toBe("session");
    expect(JSON.parse(stale.body)).toEqual({
      error: { code: "transcript_cursor_invalid", message: expect.any(String), retryable: true },
    });
    noMarkers(stale.body, [f.root, head.next_cursor!, ...markers]);
    const fresh = await f.json<Transcript>(server, first({ limit: "1" }));
    expect(fresh).toMatchObject({
      items: [{ line: 3, text: "REPLACEMENT_RESULT", reasoning_count: 1 }],
      next_cursor: null,
      total_encrypted: 1,
    });
  } finally {
    await f.close();
  }
});

test("S05 keeps reasoning and truncation stable across response byte boundaries", async () => {
  const f = sessionFixture();
  try {
    const id = "reasoning-byte-budget";
    taskWithSession(f.workspace("alpha").ledger!, selectedTask, { session: id, start: 1 });
    const records: ReturnType<typeof row>[] = [];
    const expected: ReturnType<typeof sessionItems> = [];
    for (let index = 0; index < 96; index++) {
      const marker = `RECORD_${index.toString().padStart(2, "0")}`;
      const at = 1 + index * 4;
      const wide = marker + "汉🦊".repeat(2000);
      const line = records.length + 3;
      records.push(encrypted(at));
      if (index % 2 === 0) {
        records.push(
          toolCall(at + 1, marker, JSON.stringify({ text: wide })),
          toolOutput(at + 2, marker, wide),
        );
        expected.push([line, "tool_call", 1]);
      } else {
        records.push(message(at + 1, "assistant", wide));
        expected.push([line, "agent_message", 1]);
      }
    }
    f.rollout(id, records);
    f.registry();
    const server = await f.start();
    const small = (await readPages(f, server, id, { limit: "11" })).flatMap(({ items }) => items);
    expect(sessionItems({ items: small, next_cursor: null })).toEqual(expected);

    const large: Transcript[] = [];
    let cursor: string | null = null;
    do {
      const response = await f.exchange(
        server,
        page(id, cursor ? { limit: "100", cursor } : { limit: "100" }),
      );
      expect(response.status).toBe(200);
      expect(Buffer.byteLength(response.body)).toBeLessThanOrEqual(1024 * 1024);
      const result: Transcript = JSON.parse(response.body);
      expect(result.items.length).toBeGreaterThan(0);
      expect(result.total_encrypted).toBe(96);
      cursor = result.next_cursor;
      large.push(result);
      expect(large.length).toBeLessThanOrEqual(3);
      for (const item of result.items) {
        expect(item.truncated).toBe(true);
        expect(Buffer.byteLength(JSON.stringify(item))).toBeLessThanOrEqual(24 * 1024);
        for (const value of [item.text, item.arguments, item.output]) {
          if (value === undefined) continue;
          const field = typeof value === "string" ? value : JSON.stringify(value);
          expect(Buffer.byteLength(field)).toBeLessThanOrEqual(8 * 1024);
        }
      }
    } while (cursor !== null);
    expect(large.length).toBeGreaterThan(1);
    expect(large[0].items.length).toBeLessThan(100);
    expect(large[0].items.at(-1)?.reasoning_count).toBe(1);
    expect(large[1].items[0].reasoning_count).toBe(1);
    expect(large.flatMap(({ items }) => items)).toEqual(small);
  } finally {
    await f.close();
  }
}, 20_000);

test("S06 displays no structured page for an all-encrypted snapshot and masks Raw lines", async () => {
  const f = sessionFixture();
  try {
    const id = "reasoning-raw-only";
    const ledger = f.workspace("alpha").ledger!;
    taskWithSession(ledger, selectedTask, { session: id, start: 1 });
    const markers = ["SYNTHETIC_FIRST_CIPHER", "SYNTHETIC_SECOND_CIPHER"];
    f.rollout(id, [encrypted(1, markers[0]), row(2, "event_msg", { type: "encrypted", text: markers[1] })]);
    f.registry();
    const server = await f.start();
    const structured = await f.json<Transcript>(server, page(id, { limit: "1" }));
    expect(structured).toMatchObject({ items: [], next_cursor: null, total_encrypted: 2 });
    noMarkers(JSON.stringify(structured), markers);
    const raw = await readPages(f, server, id, { view: "raw", limit: "1" }, markers);
    expect(raw.map(({ items }) => items.map(({ line, payload }) => [line, payload]))).toEqual([
      [[2, "[Encrypted content omitted]"]],
      [[3, "[Encrypted content omitted]"]],
    ]);
    expect(raw[1].next_cursor).toBeNull();
    for (const view of ["raw", "structured"]) {
      for (const q of markers) {
        const search = await f.json<Transcript>(server, page(id, { q, view }));
        expect(search).toMatchObject({ items: [], next_cursor: null });
        const invalid = await f.exchange(server, page(id, { view, cursor: q }));
        expect(invalid.status).toBe(400);
        noMarkers(JSON.stringify(search) + invalid.body, markers);
      }
    }
    const tree = await f.json<SessionList>(server, list);
    expect(tree.sessions).toEqual([expect.objectContaining({ session_id: id, encrypted_count: 2 })]);
    noMarkers(JSON.stringify(tree) + (await server.stop()), markers);
  } finally {
    await f.close();
  }
});

test("M6 every structured byte-bounded page advances and preserves the complete filtered sequence", async () => {
  const f = sessionFixture();
  try {
    const workspace = f.workspace("alpha");
    const session = "markdown-paging";
    taskWithSession(workspace.ledger!, selectedTask, { session });
    const body = "字".repeat(1900) + "\n\n| Head | Value |\n| :-- | --: |\n| Cell | **Value** |";
    const texts = [
      "# PROJECTION_PAGE start",
      ...Array.from({ length: 115 }, (_, i) => `# PROJECTION_PAGE ${i}\n\n${body}`),
      "# PROJECTION_PAGE end",
    ];
    const file = f.rollout(session, [
      turn(1, "markdown-turn", "task_started"),
      message(2, "user", "unmatched record"),
      ...texts.map((text, index) => message(index + 3, "assistant", text)),
    ]);
    const before = readFileSync(file);
    f.registry();
    const server = await f.start();
    const sightings: Transcript["items"] = [];
    const cursors = new Set<string>();
    let cursor: string | null = null;
    do {
      const result = await f.exchange(
        server,
        page(session, { q: "PROJECTION_PAGE", limit: "100", ...(cursor && { cursor }) }),
      );
      expect(result.status).toBe(200);
      expect(Buffer.byteLength(result.body)).toBeLessThanOrEqual(1024 * 1024);
      const projection: Transcript = JSON.parse(result.body);
      expect(projection.items.length).toBeGreaterThan(0);
      if (!cursor) {
        expect(projection.items.length).toBeLessThan(100);
        expect(Buffer.byteLength(JSON.stringify(texts.slice(0, 100)))).toBeLessThan(1024 * 1024);
      }
      for (const item of projection.items) {
        expect(item.kind).toBe("agent_message");
        expect(item.truncated).toBeFalsy();
        expect(item.markdown).toBeInstanceOf(Array);
        expect(JSON.stringify(item.markdown)).toContain('["h",1,');
      }
      sightings.push(...projection.items);
      cursor = projection.next_cursor;
      if (cursor) {
        expect(cursors.has(cursor)).toBe(false);
        cursors.add(cursor);
      }
    } while (cursor);
    expect(cursors.size).toBeGreaterThan(0);
    expect(sightings.map(({ line, kind, text }) => [line, kind, text])).toEqual(
      texts.map((text, index) => [index + 4, "agent_message", text]),
    );
    expect(readFileSync(file)).toEqual(before);
  } finally {
    await f.close();
  }
});
