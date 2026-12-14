import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { auditFixture } from "../helpers/audit-cli";
import { snapshot } from "../helpers/ledger-snapshot";
import { childSession, parentSession, withParentFixture } from "../ledger/parent-fixture";
import { childRework, costArchive, exclusiveChild, exclusiveParent } from "./cost-rollup-fixture";

test(
  "C03 a JSON null archive is damaged and retains the readable parent's usage",
  () =>
    withParentFixture((f) => {
      const parent = "readable-parent";
      const child = "null-archive-child";
      const audit = auditFixture(f.s);
      f.open(parentSession, parent);
      f.open(childSession, child, "local", "--parent", parent);
      const readable = costArchive(audit, parent, [exclusiveParent]);
      costArchive(audit, child, [exclusiveChild], { rework: childRework });
      const childArchive = audit.path(child, "summary.json");
      writeFileSync(childArchive, "null");
      const before = snapshot(f.s.work);

      const { rollup } = f.ledger(parentSession, "cost", "--task", parent, "--json");

      expect(rollup.parent).toMatchObject({ audit_status: "complete", usage: readable.usage });
      expect(rollup.children).toMatchObject([
        {
          task_id: child,
          audit_status: "damaged",
          usage: null,
          estimated_cost_usd: null,
          rework: null,
          billing_usage_incomplete: true,
          warnings: [expect.stringMatching(/damaged|unreadable/i)],
        },
      ]);
      expect(rollup.total).toMatchObject({
        usage: readable.usage,
        rework: readable.rework,
        child_count: 1,
        covered_child_count: 0,
        billing_usage_incomplete: true,
        estimated_cost_usd: null,
      });
      expect(readFileSync(childArchive, "utf8")).toBe("null");
      expect(snapshot(f.s.work)).toEqual(before);
    }),
  30_000,
);
