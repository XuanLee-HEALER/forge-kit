import { afterAll, beforeAll, expect, test } from "bun:test";
import { tokens } from "../helpers/audit-cli";
import {
  complete,
  context,
  event,
  installedAuditFixture,
  measured,
  native,
  task,
} from "../helpers/audit-request-fixture";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());
const withInstalled = installedAuditFixture(() => candidate);

const turn = "sample";
const usage = tokens(10, 2, 0, 3, 1);
const placeholder = { ...tokens(0, 0, 0, 0, 0), total_tokens: 998 };
const observations = [
  context(1, turn),
  native(2, turn, "ordinary-request", usage, usage),
  event(3, turn, usage, usage),
];

test(
  "A6 an anonymous cumulative replay covers an intervening placeholder without charging again",
  () =>
    withInstalled((f) => {
      const id = "placeholder-before-replay";
      task(f, id, id);
      f.put(id, [
        ...observations,
        event(4, turn, placeholder),
        event(5, turn, usage, usage),
        complete(6, turn, 1),
      ]);
      const summary = measured(f, id, usage, 21);
      expect(summary).toMatchObject({ archive_status: "complete", warnings: [] });
      expect(summary.usage_entries).toEqual([
        expect.objectContaining({ usage: expect.objectContaining(usage) }),
      ]);
    }),
  30_000,
);

test(
  "A6 a placeholder after the final cumulative observation still warns",
  () =>
    withInstalled((f) => {
      const id = "placeholder-after-final-observation";
      task(f, id, id);
      for (const extra of [[], [event(4, turn, usage, usage)]]) {
        f.put(id, [...observations, ...extra, event(5, turn, placeholder), complete(6, turn, 1)]);
        f.json("archive", id);
        const summary = f.summary(id);
        expect(summary.usage).toMatchObject(usage);
        expect(summary.warnings.join("\n")).toMatch(/inconsistent token counters/i);
        expect(summary.usage_entries).toEqual([
          expect.objectContaining({ usage: expect.objectContaining(usage) }),
        ]);
      }
    }),
  30_000,
);
