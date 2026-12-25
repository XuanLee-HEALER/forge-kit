import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { writeFixtureFile } from "./http-fixture";
import {
  noMarkers,
  rolloutBody,
  row,
  sessionFixture,
  type SessionList,
  sessionListPath,
  taskWithSession,
  toolCall,
  type Transcript,
  transcriptPath,
  turn,
} from "./session-fixture";

for (const view of ["structured", "raw"]) {
  for (const encoding of ["object", "JSON string"]) {
    for (const assignment of ["--password", "PGPASSWORD"]) {
      test(`T04 ${view} masks an entire ${assignment} argument in ${encoding} before search`, async () => {
        const f = sessionFixture();
        const task = "assignment-task";
        const session = "assignment-session";
        const prefix = "SYNTHETIC_ARG_PREFIX";
        const suffix = "SYNTHETIC_ARG_SUFFIX";
        const credential = `${prefix} ${suffix}`;
        const program = assignment === "PGPASSWORD" ? "env" : "fixture-program";
        const context = "visible-next-argument";
        try {
          taskWithSession(f.workspace("alpha").ledger!, task, { session });
          const args = { argv: [program, `${assignment}=${credential}`, context] };
          f.rollout(session, [
            row(1, "response_item", {
              type: "function_call",
              name: "shell",
              call_id: "assignment-call",
              arguments: encoding === "object" ? args : JSON.stringify(args),
            }),
          ]);
          f.registry();
          const server = await f.start();
          const read = (q?: string) =>
            f.json<Transcript>(server, transcriptPath("alpha", task, session, q ? { view, q } : { view }));
          const page = await read();
          const positive = await read(context.toUpperCase());
          expect(positive.items).toHaveLength(1);

          const entry = positive.items[0];
          const received =
            view === "raw" ? (entry.payload as { arguments: unknown }).arguments : entry.arguments;
          const safe = { argv: [program, `${assignment}=***`, context] };
          const expected = encoding === "object" ? safe : JSON.stringify(safe);
          const secrets = [prefix, suffix, credential];
          const negative = await Promise.all(secrets.map(read));
          const responses = JSON.stringify([page, positive, ...negative]);
          expect({
            maskedArgv: JSON.stringify(received) === JSON.stringify(expected),
            visibleFragments: secrets.filter((secret) => responses.includes(secret)).length,
            privateSearchHits: negative.flatMap(({ items }) => items).length,
          }).toEqual({ maskedArgv: true, visibleFragments: 0, privateSearchHits: 0 });
        } finally {
          await f.close();
        }
      });
    }
  }
}

test("T06 statistics rebuild for a new session after its original file header is evicted", async () => {
  const f = sessionFixture();
  const originalTask = "original-task";
  const replacementTask = "replacement-task";
  const archiveTask = "archive-task";
  const original = "original-session";
  const replacement = "replacement-session";
  const originalModel = "SYNTHETIC_ORIGINAL_MODEL";
  const replacementModel = "replacement-fixture-model";
  try {
    const { ledger, path: workspace } = f.workspace("alpha");
    taskWithSession(ledger!, originalTask, { session: original });
    taskWithSession(ledger!, replacementTask, { session: replacement });
    taskWithSession(ledger!, archiveTask, { status: "CLOSED", end: 10 });
    const path = f.rollout(original, [row(1, "turn_context", { model: originalModel })]);
    f.registry();
    const server = await f.start();
    const list = (task: string) => f.json<SessionList>(server, sessionListPath("alpha", task));
    expect((await list(originalTask)).sessions[0]).toMatchObject({
      session_id: original,
      model: originalModel,
      tool_calls: 0,
    });
    expect((await server.probe()).reads.some((read) => read.path === path && read.bytes > 0)).toBe(true);

    // Directed archive reads fill the header cache without revisiting the original
    // path or building statistics cursors for the archive sessions.
    const archiveSessions = Array.from({ length: 64 }, (_, index) => `unrelated-session-${index}`);
    const candidates = archiveSessions.map((id) => f.rollout(id, [], { archived: true }));
    f.summary(workspace, archiveTask, {
      task_id: archiveTask,
      sessions: archiveSessions.map((id) => ({ session_id: id })),
    });
    for (const id of archiveSessions) {
      await f.json(server, transcriptPath("alpha", archiveTask, id, { view: "raw" }));
    }
    const reads = (await server.probe()).reads.filter(({ bytes }) => bytes > 0);
    const paths = new Set(reads.map(({ path }) => path));
    expect(candidates.filter((candidate) => paths.has(candidate))).toHaveLength(candidates.length);
    expect(paths.has(path)).toBe(false);

    const before = statSync(path);
    writeFixtureFile(
      path,
      rolloutBody(replacement, [
        turn(1, "replacement-turn", "task_started"),
        row(2, "turn_context", { model: replacementModel }),
        toolCall(3, "replacement-tool"),
      ]),
    );
    const after = statSync(path);
    expect(after.dev).toBe(before.dev);
    expect(after.ino).toBe(before.ino);
    expect(after.size).toBeGreaterThan(before.size);

    const refreshed = await list(replacementTask);
    expect(refreshed.sessions.map(({ session_id }) => session_id)).toEqual([replacement]);
    noMarkers(JSON.stringify(refreshed), [originalModel]);
    expect(refreshed.sessions[0]).toMatchObject({ model: replacementModel, turns: 1, tool_calls: 1 });
  } finally {
    await f.close();
  }
}, 20_000);
