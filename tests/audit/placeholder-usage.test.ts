import { afterAll, beforeAll, expect, test } from "bun:test";
import { row, tokens } from "../helpers/audit-cli";
import {
  complete,
  context,
  event,
  installedAuditFixture,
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
const zero = tokens(0, 0, 0, 0, 0);
const ordinary = tokens(10, 2, 0, 3, 1);
const residue = { ...tokens(7, 1, 0, 2, 1), cache_write_input_tokens: null };
const budget = tokens(17, 3, 0, 5, 2);
const placeholder = { input_tokens: 0, output_tokens: 0, total_tokens: 998 };
const accounting =
  /inconsistent|invalid.*token|token.*invalid|counter reset|missing cumulative|unallocated|conflicts with request/i;

function sample(at: number, last?: object, total?: object, response_id = "sample-" + at) {
  return row(at, "event_msg", {
    type: "token_count",
    turn_id: turn,
    response_id,
    info: { last_token_usage: last, total_token_usage: total, last_usage_includes_reasoning: true },
  });
}

test(
  "A6 covered placeholders charge the trusted cumulative budget once",
  () =>
    withInstalled((f) => {
      const id = "covered-placeholders";
      task(f, id, id);
      const results = [];
      for (const mode of ["control", "same-event", "surrounded", "zero-difference"] as const) {
        f.put(id, [
          context(1, turn),
          sample(2, undefined, zero),
          event(3, turn, ordinary, undefined, "ordinary-request"),
          ...(mode === "surrounded" ? [sample(4, placeholder)] : []),
          sample(5, mode === "same-event" ? { ...zero, ...placeholder } : undefined, budget),
          ...(mode === "zero-difference" ? [sample(6, placeholder, budget)] : []),
          complete(7, turn, 1),
        ]);
        f.json("archive", id);
        const summary = f.summary(id);
        expect(summary.usage, mode).toMatchObject(budget);
        expect(summary.warnings.join("\n"), mode).toMatch(/unallocated token components/i);
        const positive = summary.usage_entries.filter(
          (entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens > 0,
        );
        expect(positive, mode).toHaveLength(2);
        expect(
          positive.map((entry: { usage: object }) => entry.usage),
          mode,
        ).toEqual([expect.objectContaining(ordinary), expect.objectContaining(residue)]);
        const cost = f.json("cost", id, "--json");
        expect(summary.billing_usage_incomplete, mode).toBe(true);
        expect(cost.estimated_cost, mode).toBeNull();
        results.push({
          usage: cost.usage,
          warnings: summary.warnings,
          estimated_cost: cost.estimated_cost,
          by_model: cost.by_model,
        });
      }
      expect(results.slice(1)).toEqual([results[0], results[0], results[0]]);
      f.put(id, [
        context(1, turn),
        sample(2, undefined, zero),
        sample(3, placeholder, budget),
        sample(4, placeholder, budget),
        complete(5, turn, 1),
      ]);
      f.json("archive", id);
      expect(f.summary(id)).toMatchObject({ archive_status: "complete", usage: budget, warnings: [] });
      expect(f.json("cost", id, "--json").estimated_cost).toBe(35);

      f.put(id, [
        context(1, turn),
        native(2, turn, "first", ordinary, ordinary),
        event(3, turn, ordinary, ordinary, "first"),
        native(4, turn, "second", { ...residue, cache_write_input_tokens: 0 }, budget),
        sample(5, placeholder, budget, "second"),
        complete(6, turn, 1),
      ]);
      f.json("archive", id);
      const mixed = f.summary(id);
      expect(mixed).toMatchObject({ archive_status: "complete", usage: budget, warnings: [] });
      expect(
        mixed.usage_entries.map((entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens),
      ).toEqual([13, 9]);
      expect(f.json("cost", id, "--json").estimated_cost).toBe(35);
    }),
  30_000,
);

test(
  "A7 untrusted placeholders and invalid counters preserve valid independent requests",
  () =>
    withInstalled((f) => {
      const id = "uncovered-placeholders";
      task(f, id, id);
      const cases = [
        ["uncovered", [sample(4, placeholder)]],
        ["nonzero-detail", [sample(4, { ...placeholder, cached_input_tokens: 1 })]],
        ["illegal-detail", [sample(4, { ...placeholder, reasoning_output_tokens: -1 })]],
        ["negative-input", [sample(4, { ...ordinary, input_tokens: -1 })]],
        ["fractional-output", [sample(4, { ...ordinary, output_tokens: 1.5 })]],
        ["unsafe-total", [sample(4, { ...placeholder, total_tokens: Number.MAX_SAFE_INTEGER + 1 })]],
        ["contradiction", [sample(4, { ...placeholder, input_tokens: 2, output_tokens: 3 })]],
        ["counter-reset", [sample(4, placeholder, zero)]],
      ] as const;
      for (const [name, bad] of cases) {
        f.put(id, [
          context(1, turn),
          event(2, turn, ordinary, ordinary, "ordinary-request"),
          ...bad,
          complete(6, turn, 1),
        ]);
        f.json("archive", id);
        const summary = f.summary(id);
        expect(summary.warnings.join("\n"), name).toMatch(accounting);
        expect(summary.usage, name).toMatchObject(ordinary);
      }

      f.put(id, [
        context(1, turn),
        event(2, turn, ordinary, ordinary, "ordinary-request"),
        sample(4, placeholder),
        sample(5, undefined, budget),
        complete(6, turn, 1),
      ]);
      f.json("archive", id);
      const recovered = f.summary(id);
      expect(recovered.usage).toMatchObject(budget);
      expect(recovered.warnings.join("\n")).not.toMatch(accounting);
      expect(f.json("cost", id, "--json").estimated_cost).toBe(35);

      for (const field of ["input_tokens", "output_tokens"] as const) {
        const valid = { ...ordinary } as Partial<typeof ordinary>;
        delete valid[field];
        f.put(id, [context(1, turn), sample(2, valid), complete(6, turn, 1)]);
        f.json("archive", id);
        expect(f.summary(id).usage).toMatchObject(ordinary);
      }
    }),
  30_000,
);
