import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import {
  input,
  task,
  context,
  complete,
  event,
  native,
  measured,
  digestKey,
  installedAuditFixture,
} from "../helpers/audit-request-fixture";

const bundle = sandbox();
let candidate: string;
let previous: string | undefined;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

const withInstalledAudit = installedAuditFixture(() => candidate);

for (const eventHasCounters of [true, false]) {
  const label = eventHasCounters
    ? "with ordinal and cumulative usage"
    : "without ordinal or cumulative usage";
  test("B3/Q4 full mirrors retain the v0.7.1 request identity when the event arrives first " + label, () => {
    previous ??= join(historicalKit(bundle, "0.7.1"), "bin/forge");
    withInstalledAudit((f) => {
      const session = "upgrade-shared-session";
      const before = "archive-before-upgrade";
      const after = "archive-after-upgrade";
      const amount = input(10);
      task(f, before, session, 0, 18);
      task(f, after, session, 5, 22);
      const eventRow = event(10, "shared-turn", amount, eventHasCounters ? amount : undefined);
      f.put(session, [
        context(6, "shared-turn"),
        complete(9, "shared-turn", 6),
        eventHasCounters ? eventRow : JSON.stringify(eventRow),
        native(10.003, "shared-turn", "shared-response", amount, amount),
      ]);

      const requestKey = digestKey(session, ["request", "shared-response"]);
      const oldSummary = measured(f, before, amount, 10);
      expect(oldSummary.usage_entries.map((entry: { key: string }) => entry.key)).toEqual([requestKey]);
      const original = readFileSync(f.path(before, "summary.json"));
      f.s.ok([candidate, "sync", f.s.work]);
      const newSummary = measured(f, after, amount, 10);
      expect(newSummary.usage_entries.map((entry: { key: string }) => entry.key)).toEqual([requestKey]);
      const daily = f.json("cost", "--days", "1", "--json");
      expect(daily).toMatchObject({
        coverage: { matched_tasks: 2, readable_summaries: 2 },
        usage: amount,
        estimated_cost: 10,
      });
      expect((daily.warnings as string[]).join("\n")).toMatch(/shared session/i);
      expect(readFileSync(f.path(before, "summary.json"))).toEqual(original);
    }, previous);
  }, 30_000);
}
