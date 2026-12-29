import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Rework, Summary } from "../../src/ledger/archive/summary";
import { roles, stages, sumUsage, tokenFields, usageBuckets } from "../../src/ledger/cost-facts/usage";
import { type auditFixture, timestamp, tokens } from "../helpers/audit-cli";

type Fixture = ReturnType<typeof auditFixture>;
type Entry = Summary["usage_entries"][number];

export const parentRework: Rework = {
  review_records: 1,
  review_rounds: 2,
  review_blocked: 3,
  review_incomplete: 4,
  verify_failures: 5,
  test_failures: 6,
  lint_failures: 7,
  build_failures: 8,
  spec_amendments: 9,
};

export const childRework: Rework = {
  review_records: 9,
  review_rounds: 8,
  review_blocked: 7,
  review_incomplete: 6,
  verify_failures: 5,
  test_failures: 4,
  lint_failures: 3,
  build_failures: 2,
  spec_amendments: 1,
};

export const measured = (input: number, cached: number, output: number) => ({
  ...tokens(input, cached, 0, output, 0),
  uncached_input_tokens: input - cached,
  cache_hit_rate: input ? cached / input : null,
});

function entry(
  id: string,
  at: number,
  usage: ReturnType<typeof measured>,
  role: Entry["role"] = "main",
  stage: Entry["stage"] = "impl",
  model = "model-a",
): Entry {
  return {
    key: Bun.CryptoHasher.hash("sha256", id, "hex"),
    session_id: id === "common" ? "common-session" : id,
    ts: timestamp(at),
    role,
    stage,
    model,
    usage,
  };
}

export const exclusiveParent = entry("main-session", 5, measured(70, 10, 10));
export const exclusiveChild = entry(
  "child-session",
  35,
  measured(30, 20, 10),
  "executor",
  "verify",
  "model-b",
);
export const shared = entry("common", 20, measured(15, 5, 5));

/** Publish a private v1 archive with controlled increments and metadata for billing checks. */
export function costArchive(
  f: Pick<Fixture, "path">,
  task_id: string,
  entries: Entry[],
  options: {
    start?: number;
    end?: number;
    archiveStatus?: Summary["archive_status"];
    billingIncomplete?: boolean;
    warnings?: string[];
    rework?: Rework;
  } = {},
) {
  const {
    start = 0,
    end = 50,
    archiveStatus = "complete",
    billingIncomplete = false,
    warnings = [],
    rework = parentRework,
  } = options;
  const usage = entries.map((item) => item.usage);
  const sessionIds = [...new Set(entries.map((item) => item.session_id))];
  const modelIds = [...new Set(entries.map((item) => item.model))];
  const summary: Summary = {
    schema_version: 1,
    task_id,
    status: "OPEN",
    endpoint: "local",
    created_at: timestamp(start),
    closed_at: null,
    captured_at: timestamp(end),
    wall_clock_ms: (end - start) * 1000,
    active_ms: null,
    archive_status: archiveStatus,
    warnings,
    shared_session: sessionIds.includes("common-session"),
    overlapping_tasks: [],
    usage_entries: entries,
    sessions: sessionIds.map((session_id) => ({
      session_id,
      parent_session_id: null,
      turns: 1,
      encrypted_count: 0,
      role: null,
      model: null,
      effort: null,
      started_at: timestamp(start),
      ended_at: timestamp(end),
      tool_calls: 0,
      usage: sumUsage(entries.filter((item) => item.session_id === session_id).map((item) => item.usage)),
    })),
    usage: sumUsage(usage),
    usage_missing: tokenFields.filter((field) => !usage.length || usage.some((item) => item[field] === null)),
    billing_usage_incomplete: billingIncomplete,
    by_role: usageBuckets(roles, usage, (index) => entries[index]!.role),
    by_stage: usageBuckets(stages, usage, (index) => entries[index]!.stage),
    by_model: usageBuckets(modelIds, usage, (index) => entries[index]!.model),
    rework,
  };
  const path = f.path(task_id, "summary.json");
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(dirname(directory), 0o700);
  writeFileSync(path, JSON.stringify(summary), { mode: 0o600 });
  return summary;
}

export const pricing = ["model-a", "model-b"]
  .map((model) => `\n[pricing."${model}"]\ninput_per_1m = 2\ncached_input_per_1m = 1\noutput_per_1m = 4\n`)
  .join("");

/** Keep fixture task dates explicit so ordering and filtering exercise ledger timestamps. */
export function setCreation(f: Fixture, id: string, at: string) {
  f.db((db) => db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(at, id));
}

/** Observe the persistent ledger schema and entries through a read-only database connection. */
export function databaseVersion(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    return db.query("PRAGMA user_version").get();
  } finally {
    db.close();
  }
}

export const modelConfig = ".workbench/models.toml";
export const ledgerPath = (f: Fixture) => join(f.s.work, ".workbench/ledger/ledger.sqlite");

export function expectUnchangedSelfCost(report: Record<string, unknown>, archive: Summary) {
  for (const field of ["usage", "by_role", "by_stage", "by_model", "rework"] as const)
    expect(report[field], field).toEqual(archive[field]);
  expect(report.estimated_cost_usd).toBe(report.estimated_cost);
}
