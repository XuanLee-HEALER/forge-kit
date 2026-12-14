import { expect, test } from "bun:test";
import { redactReport } from "../../src/ui/http/cost-response";

test("H07 metric restoration rejects collisions and invalid values at nested report positions", () => {
  const first = "COST_BUCKET_FIRST_SECRET";
  const second = "COST_BUCKET_SECOND_SECRET";
  const forged = "FORGED_MEASUREMENT_SECRET";
  const privateLabel = (value: string) => JSON.stringify({ contact_email: value });
  const metric = { total_tokens: 20, cache_hit_rate: 0.5 };
  const buckets = {
    [privateLabel(first)]: { total_tokens: 31 },
    [privateLabel(second)]: { total_tokens: 53 },
    public: metric,
  };
  const report = {
    rollup: {
      parent: { title: "Readable parent", usage: { total_tokens: -4 }, estimated_cost_usd: -2 },
      children: [
        {
          title: "Readable child",
          usage: { total_tokens: 1 / 3, cache_hit_rate: 1.25, ["api_token"]: forged },
          estimated_cost_usd: Number.POSITIVE_INFINITY,
          rework: { test_failures: -1, verify_failures: 3 },
        },
      ],
      total: {
        usage: metric,
        estimated_cost_usd: 0.00042,
        child_count: 7,
        covered_child_count: -1,
        by_model: buckets,
        by_role: buckets,
        by_stage: buckets,
        rework: { review_rounds: 2, spec_amendments: 0 },
      },
      warnings: ["Readable warning"],
      untrusted: {
        total_tokens: `API_TOKEN=${forged}`,
        cache_hit_rate: `API_TOKEN=${forged}`,
        estimated_cost_usd: `API_TOKEN=${forged}`,
      },
    },
  };
  const safe = redactReport(report) as {
    rollup: {
      parent: { usage: Record<string, unknown>; estimated_cost_usd: unknown };
      children: {
        usage: Record<string, unknown>;
        estimated_cost_usd: unknown;
        rework: Record<string, unknown>;
      }[];
      total: Record<string, unknown>;
    };
  };
  const serialized = JSON.stringify(safe);
  for (const marker of [first, second, forged]) expect(serialized).not.toContain(marker);
  const {
    parent,
    children: [child],
    total,
  } = safe.rollup;
  for (const value of [
    parent.usage.total_tokens,
    parent.estimated_cost_usd,
    child.usage.total_tokens,
    child.usage.cache_hit_rate,
    child.estimated_cost_usd,
    child.rework.test_failures,
    total.covered_child_count,
  ])
    expect(value ?? null).toBeNull();
  expect(child.rework.verify_failures).toBe(3);
  expect(total).toMatchObject({
    usage: metric,
    estimated_cost_usd: 0.00042,
    child_count: 7,
    rework: { review_rounds: 2, spec_amendments: 0 },
  });
  for (const name of ["by_role", "by_stage", "by_model"]) {
    const safeBuckets = total[name] as Record<string, unknown>;
    expect<unknown[]>([undefined, null, "***"]).toContain(safeBuckets[privateLabel("***")]);
    expect(safeBuckets.public).toEqual(metric);
  }
  expect(serialized).toContain("Readable parent");
  expect(serialized).toContain("Readable warning");
});
