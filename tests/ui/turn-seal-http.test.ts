import { expect, test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { auditCommand } from "./audit-http-fixture";
import { instancePath, taskPath } from "./http-fixture";
import { encodeRecord, sessionFixture, sessionListPath, taskWithSession, turn } from "./session-fixture";

for (const surface of ["sessions", "task cost", "instance cost"] as const) {
  test(`B04 Observatory ${surface} observes and persists a sealed terminal archive`, async () => {
    const f = sessionFixture();
    try {
      const workspace = f.workspace("alpha");
      const ledger = workspace.ledger!;
      const env = { ...f.env, FORGE_CODEX_SESSIONS_DIR: f.sessions, FORGE_WORKBENCH_ROOT: workspace.path };
      const usage = input(41);
      function closed(id: string) {
        const session = reviewSession(id);
        taskWithSession(ledger, id, { session });
        const file = f.rollout(session, [
          turn(2, "work", "task_started"),
          context(3, "work"),
          event(4, "work", usage, undefined, "fixture-request"),
        ]);
        auditCommand(workspace.path, env, [
          "ledger",
          "close",
          id,
          "--force-incomplete",
          "--reason",
          "Fixture without repositories",
        ]);
        const summary = join(workspace.path, ".workbench", "audit", id, "summary.json");
        const before = readFileSync(summary, "utf8");
        expect(JSON.parse(before)).toMatchObject({
          archive_status: "partial",
          warnings: expect.arrayContaining(["Turn boundaries are incomplete"]),
        });
        appendFileSync(file, encodeRecord(complete(12, "work", 2)));
        expect(readFileSync(summary, "utf8")).toBe(before);
        return { session, summary, before };
      }
      const id = "http-seal";
      const selected = closed(id);
      const other = surface === "instance cost" ? null : closed("http-unrelated");
      const before = snapshot(workspace.path);
      f.registry();
      const server = await f.start();
      if (surface === "sessions") {
        expect(await f.json(server, sessionListPath("alpha", id))).toMatchObject({
          source: "archive",
          warnings: [],
          sessions: [{ session_id: selected.session, turns: 1, usage: { total_tokens: 41 } }],
        });
      } else if (surface === "task cost") {
        expect(await f.json(server, taskPath("alpha", id) + "/cost")).toMatchObject({
          rollup: { parent: { audit_status: "complete", usage } },
        });
      } else {
        expect(await f.json(server, instancePath("alpha") + "/cost?days=all")).toMatchObject({
          coverage: { partial_summaries: 0, readable_summaries: 1 },
          usage,
        });
      }
      expect(JSON.parse(readFileSync(selected.summary, "utf8"))).toMatchObject({
        archive_status: "complete",
        warnings: [],
        usage,
      });
      if (other) expect(readFileSync(other.summary, "utf8")).toBe(other.before);
      expect(snapshot(workspace.path)).toEqual(before);
    } finally {
      await f.close();
    }
  }, 30_000);
}
