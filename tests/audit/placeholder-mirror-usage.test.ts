import { expect, test } from "bun:test";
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

test("A6 a placeholder can match the unchanged cumulative usage of an anonymous mirror", () => {
  const bundle = sandbox();
  try {
    const candidate = releaseCLI(bundle);
    installedAuditFixture(() => candidate)((f) => {
      const id = "anonymous-placeholder-mirror";
      const turn = "sample";
      const usage = tokens(10, 2, 0, 3, 1);
      const placeholder = { ...tokens(0, 0, 0, 0, 0), total_tokens: 998 };
      task(f, id, id);
      const observations = [
        context(1, turn),
        native(2, turn, "ordinary-request", usage, usage),
        event(3, turn, usage, usage),
      ];
      for (const extra of [[], [event(4, turn, placeholder, usage)]]) {
        f.put(id, [...observations, ...extra, complete(5, turn, 1)]);
        const summary = measured(f, id, usage, 21);
        expect(summary).toMatchObject({ archive_status: "complete", warnings: [] });
        expect(
          summary.usage_entries.map((entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens),
        ).toEqual([13]);
      }
    });
  } finally {
    bundle.cleanup();
  }
}, 30_000);
