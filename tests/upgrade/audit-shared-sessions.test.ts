import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { amount, task, archive, sharedSessionFixture } from "../helpers/audit-shared-session-fixture";

const bundles = sandbox();
let candidate: string;
let legacy: string;
beforeAll(() => {
  candidate = releaseCLI(bundles);
  legacy = join(historicalKit(bundles, "0.6.4"), "bin/forge");
}, 45_000);
afterAll(() => bundles.cleanup());

const withInstalled = sharedSessionFixture(() => candidate);

test(
  "A02 and A03 installed upgrade can read legacy summaries and discloses imprecise overlap totals",
  () =>
    withInstalled((f) => {
      task(f, "legacy-window", "legacy-shared", 10, 20);
      f.put("legacy-shared", [amount(10, 3), amount(15, 7), amount(20, 11), amount(21, 13)]);
      const old = archive(f, "legacy-window");
      const original = readFileSync(f.path("legacy-window", "summary.json"));
      expect(old.usage.total_tokens).toBeGreaterThan(0);

      f.s.ok([candidate, "sync", f.s.work]);
      expect(f.json("cost", "legacy-window", "--json").usage.total_tokens).toBe(old.usage.total_tokens);
      expect(readFileSync(f.path("legacy-window", "summary.json"))).toEqual(original);

      task(f, "modern-window", "legacy-shared", 15, 21);
      const current = archive(f, "modern-window");
      expect(current.usage.total_tokens).toBe(31);
      expect(current.overlapping_tasks).toEqual(["legacy-window"]);
      const parsed = f.json("cost", "--days", "1", "--json");
      const human = f.call("cost", "--days", "1");
      expect(parsed).toMatchObject({ usage: null, estimated_cost: null });
      expect(JSON.stringify(parsed.warnings)).toMatch(
        /exact aggregate usage (?:is )?unavailable|无法.*精确/i,
      );
      expect(human).toMatch(/exact aggregate usage (?:is )?unavailable|无法.*精确/i);
      expect(readFileSync(f.path("legacy-window", "summary.json"))).toEqual(original);
    }, legacy),
  30_000,
);
