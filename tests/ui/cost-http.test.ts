import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Summary } from "../../src/audit/summary";
import { roles, stages, sumUsage, usageBuckets } from "../../src/audit/usage";
import { appendEventInTx } from "../../src/ledger/transactions";
import { sensitiveRuntimeKey } from "../../src/shared/redact";
import * as redaction from "../../src/ui/response-redaction";
import { row, timestamp, tokenCount, tokens } from "../helpers/audit-cli";
import { withLegacyLedger } from "../helpers/legacy-ledger";
import { auditCommand } from "./audit-http-fixture";
import { httpFixture, instancePath, taskPath, writeFixtureFile } from "./http-fixture";
import { noMarkers, rolloutBody, taskWithSession, turn } from "./session-fixture";

const day = 86_400_000;
const clock = Date.parse(timestamp(90));
const instanceCost = instancePath("alpha") + "/cost";
const taskCost = (task: string) => taskPath("alpha", task) + "/cost";
const instanceFields = [
  "average_usage",
  "average_usage_denominators",
  "by_role",
  "by_stage",
  "coverage",
  "estimated_cost",
  "rework_top",
  "role_shares",
  "since_at",
  "stage_shares",
  "usage",
  "warnings",
];

type Report = Partial<Summary> & {
  days?: number | "all";
  since_at: string | null;
  coverage: Record<string, number>;
  estimated_cost: number | null;
  estimated_cost_usd?: number | null;
  rollup?: unknown;
  warnings: string[];
  rework_top?: { task_id: string; score: number }[];
};

// Report counters are already public. Apply the UI text rules to the CLI's labels and strings.
function publicCost(value: unknown): unknown {
  if (typeof value === "string") return redaction.redactUiText(value);
  if (Array.isArray(value)) return value.map(publicCost);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [
      redaction.redactUiText(key),
      child !== null && typeof child !== "number" && sensitiveRuntimeKey(key) ? "***" : publicCost(child),
    ]),
  );
}

/** Keep the baseline CLI shape for the HTTP comparison and fixed regression digest. */
function legacyTaskCost({ estimated_cost_usd: _usd, rollup: _rollup, ...legacy }: Report) {
  return legacy;
}

function expectPublicTaskCost(report: Report) {
  for (const field of ["usage_entries", "rollup", "estimated_cost_usd"])
    expect(Object.hasOwn(report, field), field).toBe(false);
}

function fixture(nowAt = clock) {
  const f = httpFixture();
  const alpha = f.workspace("alpha");
  const bravo = f.workspace("bravo");
  const ledger = alpha.ledger!;
  const sessions = join(f.root, "codex", "sessions");
  const env = { ...f.env, FORGE_CODEX_SESSIONS_DIR: sessions };
  const preload = join(f.root, "clock.ts");
  writeFixtureFile(preload, `Date.now = () => ${nowAt};\n`);
  f.registry();

  const created = (id: string, at: string) =>
    ledger.db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(at, id);
  const open = (id: string, session?: string) => taskWithSession(ledger, id, { session, start: -20 });
  const put = (
    id: string,
    model: string,
    usage: ReturnType<typeof tokens> | null,
    options: { parent?: string; role?: string; malformed?: boolean } = {},
  ) =>
    writeFixtureFile(
      join(sessions, `rollout-${id}.jsonl`),
      rolloutBody(
        id,
        [
          turn(2, "work", "task_started"),
          row(2, "turn_context", { turn_id: "work", model, effort: "low" }),
          ...(usage ? [{ ...tokenCount(3, usage), ordinal: 3 }] : []),
          ...(options.malformed ? ["malformed usage evidence"] : []),
          turn(4, "work", "task_complete"),
        ],
        options,
      ),
    );
  const archivePath = (id: string) => join(alpha.path, ".workbench/audit", id, "summary.json");
  const archive = (id: string, ...args: string[]) =>
    auditCommand(alpha.path, env, ["ledger", "archive", id, ...args]);
  const cli = (...args: string[]) =>
    auditCommand<Report>(alpha.path, env, ["ledger", "cost", ...args, "--json"], preload);
  const price = (model: string, input: number, cached: number, output: number) =>
    `\n[pricing."${model}"]\ninput_per_1m = ${input}\ncached_input_per_1m = ${cached}\noutput_per_1m = ${output}\n`;
  const config = join(alpha.path, ".workbench/models.toml");
  writeFixtureFile(
    config,
    f.read(config) + price("model-fixture-a", 2, 1, 4) + price("model-fixture-b", 3, 2, 5),
  );

  function rework(task_id: string) {
    appendEventInTx(ledger.db, {
      task_id,
      event_type: "SPEC_AMENDED",
      actor: "user",
      ts: timestamp(10),
      payload: { reason: "Fixture amendment after rollout" },
    });
    for (const kind of ["verify", "test", "lint", "build"]) {
      appendEventInTx(ledger.db, {
        task_id,
        event_type: "EVIDENCE_CAPTURED",
        actor: "tool",
        ts: timestamp(11),
        payload: {
          kind,
          status: "fail",
          source: "tool",
          meta: { started_at: timestamp(10), ended_at: timestamp(11) },
        },
      });
    }
    for (const report_status of ["blocked", "incomplete"]) {
      appendEventInTx(ledger.db, {
        task_id,
        event_type: "EVIDENCE_CAPTURED",
        actor: "subagent",
        ts: timestamp(12),
        repo: ".",
        branch: "fixture",
        payload: {
          kind: "review",
          source: "subagent",
          meta: {
            report_status,
            report_sha256: "fixture",
            base_sha: "a".repeat(40),
            head_sha: "b".repeat(40),
          },
        },
      });
    }
  }

  return { ...f, alpha, bravo, open, put, created, archivePath, archive, cli, config, rework };
}

const rootTokens = tokens(100, 20, 0, 30, 0);
const childTokens = tokens(40, 10, 0, 10, 0);

function shared(f: ReturnType<typeof fixture>) {
  f.open("priced-one", "shared-root");
  f.open("priced-two", "shared-root");
  f.rework("priced-one");
  f.put("shared-root", "model-fixture-a", rootTokens);
  f.put("shared-child", "model-fixture-b", childTokens, { parent: "shared-root", role: "executor" });
  f.archive("priced-one");
  f.archive("priced-two");
}

test("M3 C01 instance windows and model buckets share CLI accounting at the exact same clock", async () => {
  const f = fixture();
  const now = spyOn(Date, "now").mockReturnValue(clock);
  try {
    shared(f);
    const server = f.start();
    async function compare(raw?: string) {
      const http = await f.json<Report>(server, instanceCost + (raw ? "?days=" + raw : ""));
      const expectedDays = raw === "all" ? raw : Number(raw ?? 30);
      const cli = f.cli(...(expectedDays === "all" ? [] : ["--days", String(expectedDays)]));
      expect(Object.keys(cli).sort()).toEqual(instanceFields);
      expect(http.days).toBe(expectedDays);
      expect(http.since_at).toBe(
        expectedDays === "all" ? null : new Date(clock - expectedDays * day).toISOString(),
      );
      const { days: _days, by_model: _models, ...common } = http;
      expect<unknown>(common).toEqual(publicCost(cli));
      return http;
    }

    const baseline = await compare("7");
    expect(baseline).toMatchObject({
      usage: {
        input_tokens: 140,
        cached_input_tokens: 30,
        output_tokens: 40,
        total_tokens: 180,
        cache_hit_rate: 30 / 140,
      },
      average_usage: { total_tokens: 90 },
      average_usage_denominators: { total_tokens: 2 },
      by_role: { main: { total_tokens: 130 }, executor: { total_tokens: 50 } },
      by_stage: { unclassified: { total_tokens: 180 } },
      role_shares: { main: 130 / 180, executor: 50 / 180 },
      stage_shares: { unclassified: 1 },
      by_model: {
        "model-fixture-a": {
          input_tokens: 100,
          cached_input_tokens: 20,
          output_tokens: 30,
          total_tokens: 130,
        },
        "model-fixture-b": { input_tokens: 40, cached_input_tokens: 10, output_tokens: 10, total_tokens: 50 },
      },
      coverage: { matched_tasks: 2, readable_summaries: 2, missing_summaries: 0 },
    });
    expect(baseline.estimated_cost).toBeCloseTo(0.00046, 12);
    expect(baseline.rework_top?.map(({ task_id, score }) => [task_id, score])).toEqual([
      ["priced-one", 7],
      ["priced-two", 0],
    ]);
    expect(baseline.warnings.join(" ")).toMatch(/shared session/i);

    const originalPriceArchive = f.read(f.archivePath("priced-two"));
    f.put("shared-root", "model-fixture-a", tokens(101, 20, 0, 30, 0));
    f.archive("priced-two");
    const conflict = await compare("7");
    expect(conflict).toMatchObject({
      usage: null,
      average_usage: null,
      by_model: null,
      by_role: null,
      by_stage: null,
      role_shares: null,
      stage_shares: null,
      estimated_cost: null,
      coverage: { readable_summaries: 2, damaged_summaries: 0 },
    });
    expect(conflict.warnings.join(" ")).toMatch(/conflicting measurements/i);
    writeFixtureFile(f.archivePath("priced-two"), originalPriceArchive);

    // An unreadable ledger date falls back to a valid creation time in the summary.
    f.created("priced-two", "invalid ledger date with valid summary date");
    for (const [id, created] of [
      ["on-seven-day-boundary", new Date(clock - 7 * day).toISOString()],
      ["before-seven-day-boundary", new Date(clock - 7 * day - 1).toISOString()],
      ["before-thirty-days", new Date(clock - 30 * day - 1).toISOString()],
      ["before-ninety-days", new Date(clock - 90 * day - 1).toISOString()],
      ["unknown-date", "invalid creation time"],
    ]) {
      f.open(id);
      f.created(id, created);
    }
    for (const [window, matched] of [
      [undefined, 4],
      ["7", 3],
      ["30", 4],
      ["90", 5],
      ["all", 7],
      ["11", 4],
    ] as const) {
      const result = await compare(window);
      expect(result.coverage).toMatchObject({
        matched_tasks: matched,
        readable_summaries: 2,
        missing_summaries: matched - 2,
        unknown_creation_time: window === "all" ? 0 : 1,
      });
      expect(result.estimated_cost).toBeNull();
    }
    for (const raw of [
      "0",
      "-1",
      "1.5",
      "fixture-invalid-cost-marker",
      "100100000",
      "99999999999999999999",
    ]) {
      const bad = await f.exchange(server, instanceCost + "?days=" + encodeURIComponent(raw));
      expect(bad.status).toBe(400);
      noMarkers(bad.body, ["fixture-invalid-cost-marker"]);
    }
  } finally {
    now.mockRestore();
    await f.close();
  }
}, 30_000);

test("M3 C02 task cost preserves coverage, unknown estimates, labels and the existing request boundary", async () => {
  const f = fixture();
  const now = spyOn(Date, "now").mockReturnValue(clock);
  try {
    shared(f);
    f.created("priced-one", new Date(clock - 100 * day).toISOString());
    f.open("missing");
    f.open("damaged");
    writeFixtureFile(f.archivePath("damaged"), "{ invalid archive");
    f.open("partial", "partial");
    f.put("partial", "model-fixture-a", rootTokens, { malformed: true });
    f.archive("partial");
    f.open("no-usage", "no-usage");
    f.put("no-usage", "model-fixture-a", null);
    f.archive("no-usage");
    f.open("no-rollout");
    f.archive("no-rollout");
    f.open("unpriced", "unpriced");
    const label = '{"contact_email":"fixture-cost-label"}';
    f.put("unpriced", label, rootTokens);
    f.archive("unpriced");
    taskWithSession(f.bravo.ledger!, "outside-instance");

    const protectedFiles = [
      f.alpha.dbPath,
      f.alpha.dbPath + "-wal",
      f.bravo.dbPath,
      f.bravo.dbPath + "-wal",
      f.config,
      join(f.alpha.path, ".workbench/workbench.yaml"),
      f.registryPath,
      ...[
        "priced-one",
        "priced-two",
        "damaged",
        "partial",
        "missing",
        "unpriced",
        "no-usage",
        "no-rollout",
      ].map(f.archivePath),
    ];
    const snapshots = protectedFiles.map((path) => (existsSync(path) ? readFileSync(path) : null));
    const server = f.start();
    const read = async (id: string) => {
      const http = await f.json<Report>(server, taskCost(id));
      const { usage_entries: _entries, ...legacy } = legacyTaskCost(f.cli(id));
      expectPublicTaskCost(http);
      expect<unknown>(http).toEqual(publicCost(legacy));
      expect(http.since_at).toBeNull();
      expect(http.coverage.matched_tasks).toBe(1);
      return http;
    };
    expect(
      (await f.json<Report>(server, instanceCost)).rework_top?.some(
        ({ task_id }) => task_id === "priced-one",
      ),
    ).toBe(false);
    const full = await read("priced-one");
    expect(full).toMatchObject({
      shared_session: true,
      overlapping_tasks: ["priced-two"],
      by_model: { "model-fixture-a": { total_tokens: 130 }, "model-fixture-b": { total_tokens: 50 } },
      usage: { total_tokens: 180 },
      rework: {
        review_records: 2,
        review_rounds: 1,
        review_blocked: 1,
        review_incomplete: 1,
        verify_failures: 1,
        test_failures: 1,
        lint_failures: 1,
        build_failures: 1,
        spec_amendments: 1,
      },
    });
    expect(full.estimated_cost).toBeCloseTo(0.00046, 12);
    const cases = [
      ["missing", { missing_summaries: 1, readable_summaries: 0 }, /no audit summary/i, undefined],
      ["damaged", { damaged_summaries: 1, missing_summaries: 0 }, /damaged or unreadable/i, undefined],
      ["partial", { partial_summaries: 1, readable_summaries: 1 }, /coverage is incomplete/i, 130],
      [
        "no-usage",
        { readable_summaries: 1, no_rollout_summaries: 0 },
        /complete estimate is unavailable/i,
        null,
      ],
      ["no-rollout", { no_rollout_summaries: 1, readable_summaries: 1 }, /coverage is incomplete/i, null],
      ["unpriced", { readable_summaries: 1 }, /complete estimate is unavailable/i, 130],
    ] as const;
    for (const [id, coverage, warning, total] of cases) {
      const report = await read(id);
      expect(report.coverage, id).toMatchObject(coverage);
      expect(report.estimated_cost, id).toBeNull();
      expect(report.usage?.total_tokens, id).toBe(total);
      expect(report.warnings.join(" "), id).toMatch(warning);
    }
    const unpriced = await read("unpriced");
    expect(unpriced.rework?.review_rounds).toBe(0);
    expect(Object.hasOwn(await read("missing"), "rework")).toBe(false);
    expect(Object.keys(f.cli("unpriced").by_model ?? {})).toContain(label);
    noMarkers(JSON.stringify(unpriced), ["fixture-cost-label"]);
    expect(Object.keys(unpriced.by_model ?? {})).toContain('{"contact_email":"***"}');

    for (const path of [instanceCost, taskCost("priced-one")]) {
      expect((await f.exchange(server, path, { method: "POST" })).status).toBe(405);
      expect((await f.exchange(server, path, { origin: "https://outside.invalid" })).status).toBe(403);
    }
    for (const path of [
      taskCost("outside-instance"),
      taskCost("unknown"),
      instancePath("unknown") + "/cost",
    ]) {
      expect((await f.exchange(server, path)).status).toBe(404);
    }

    await f.json(server, instanceCost + "?days=all");
    for (const [index, path] of protectedFiles.entries()) {
      expect(existsSync(path) ? readFileSync(path) : null).toEqual(snapshots[index]);
    }
    expect(existsSync(f.calls)).toBe(false);

    f.put("missing", "model-fixture-a", rootTokens);
    f.archive("missing", "--session", "missing");
    const recovered = await read("missing");
    expect(recovered.coverage).toMatchObject({ missing_summaries: 0, readable_summaries: 1 });
    expect(recovered.usage?.total_tokens).toBe(130);
    expect(recovered.estimated_cost).toBeCloseTo(0.0003, 12);
  } finally {
    now.mockRestore();
    await f.close();
  }
}, 30_000);

/** Create a fixed archive and a shared copy for a sizable but fully verifiable report. */
function largeReport(f: ReturnType<typeof fixture>, marker: string) {
  const at = "2026-01-01T00:00:00.000Z";
  const usage = {
    ...tokens(100, 20, 0, 30, 0),
    uncached_input_tokens: 80,
    cache_hit_rate: 0.2,
  };
  const entries: Summary["usage_entries"] = Array.from({ length: 2_048 }, (_, index) => ({
    key: Bun.CryptoHasher.hash("sha256", String(index), "hex"),
    session_id: "fixture-cost-session",
    ts: at,
    role: "main",
    stage: "impl",
    model: "model-fixture-a",
    usage,
  }));
  const totals = entries.map((entry) => entry.usage);
  const summary = {
    schema_version: 1,
    status: "OPEN",
    endpoint: "local",
    created_at: at,
    closed_at: null,
    captured_at: at,
    wall_clock_ms: 0,
    active_ms: null,
    archive_status: "complete",
    warnings: ["Synthetic archive warning."],
    shared_session: true,
    usage_entries: entries,
    sessions: [
      {
        session_id: "fixture-cost-session",
        parent_session_id: null,
        turns: 1,
        encrypted_count: 0,
        role: "main",
        model: "model-fixture-a",
        effort: JSON.stringify({ contact_email: marker }),
        started_at: at,
        ended_at: at,
        tool_calls: 0,
        usage: sumUsage(totals),
      },
    ],
    usage: sumUsage(totals),
    usage_missing: [],
    billing_usage_incomplete: false,
    by_role: usageBuckets(roles, totals, () => "main"),
    by_stage: usageBuckets(stages, totals, () => "impl"),
    by_model: usageBuckets(["model-fixture-a"], totals, () => "model-fixture-a"),
    rework: {
      review_records: 2,
      review_rounds: null,
      review_blocked: 1,
      review_incomplete: 1,
      verify_failures: 1,
      test_failures: 1,
      lint_failures: 0,
      build_failures: 1,
      spec_amendments: 1,
    },
  };
  for (const [task_id, other] of [
    ["large-report", "shared-report"],
    ["shared-report", "large-report"],
  ] as const) {
    f.open(task_id);
    f.created(task_id, at);
    const path = f.archivePath(task_id);
    writeFixtureFile(path, JSON.stringify({ ...summary, task_id, overlapping_tasks: [other] }));
    chmodSync(path, 0o600);
    chmodSync(dirname(path), 0o700);
    chmodSync(dirname(dirname(path)), 0o700);
  }
  return entries.length;
}

/** Compare complete parsed fixture payloads, including every detail entry, with 0.10.4. */
const reportDigest = (report: unknown) => Bun.CryptoHasher.hash("sha256", JSON.stringify(report), "hex");

test("H06 task cost omits accounting entries before redaction while preserving complete cost reports", async () => {
  const fixedClock = Date.parse("2026-01-02T00:00:00.000Z");
  const f = fixture(fixedClock);
  const now = spyOn(Date, "now").mockReturnValue(fixedClock);
  const redact = spyOn(redaction, "redactUiValue");
  try {
    const marker = "fixture-cost-redaction";
    const count = largeReport(f, marker);
    const server = f.start();
    const exchange = await f.exchange(server, taskCost("large-report"));
    expect(exchange.status).toBe(200);
    expect(exchange.headers["content-encoding"]).toBeUndefined();
    const taskHttp = JSON.parse(exchange.body) as Report;
    const instanceHttp = await f.json<Report>(server, instanceCost + "?days=7");
    const taskCli = f.cli("large-report");
    const instanceCli = f.cli();
    const baselineTask = legacyTaskCost(taskCli);
    const legacyTask = publicCost(baselineTask) as Report;
    expect(legacyTask.usage_entries).toHaveLength(count);
    const { usage_entries: _entries, ...expectedTask } = legacyTask;
    const oldBytes = Buffer.byteLength(JSON.stringify(legacyTask), "utf8");
    const newBytes = Buffer.byteLength(exchange.body, "utf8");
    expect(newBytes).toBeLessThan(oldBytes);
    expectPublicTaskCost(taskHttp);
    expect(taskHttp).toEqual(expectedTask);
    // Captured from the real 0.10.4 HTTP and CLI entry points at the same fixture clock.
    expect({
      taskHttpWithoutEntries: reportDigest(taskHttp),
      taskCli: reportDigest(baselineTask),
      instanceHttp: reportDigest(instanceHttp),
      instanceCli: reportDigest(instanceCli),
    }).toEqual({
      taskHttpWithoutEntries: "d08eb0bbec2e255b499c2a503c16da68ad265e43ffb734cec3ce58750a21069f",
      taskCli: "efcb5878df9530f05492d111419302443e34dfe68b8218f27bfff41d20ccf60d",
      instanceHttp: "54b6bd97f2d408ff5a94ee92032a5c523954d4f416dc57ffee3a2f66e93f2cd2",
      instanceCli: "0ee693039802760b6f6489f702f1f38c9b47eb266b784b16d5cd91b7f8b685c3",
    });
    expect(taskHttp.rework?.review_rounds).toBeNull();
    expect(taskHttp.rework?.lint_failures).toBe(0);
    expect(taskHttp.estimated_cost).toBeGreaterThan(0);

    const taskRedactionInputs = redact.mock.calls
      .map(([value]) => value)
      .filter(
        (value): value is Report =>
          !!value &&
          typeof value === "object" &&
          "task_id" in value &&
          value.task_id === "large-report" &&
          "coverage" in value,
      );
    expect(taskRedactionInputs).toHaveLength(1);
    expectPublicTaskCost(taskRedactionInputs[0]!);
    expect(taskRedactionInputs[0]?.sessions?.[0]?.effort).toContain(marker);
    expect(taskHttp.sessions?.[0]?.effort).toBe('{"contact_email":"***"}');
    noMarkers(exchange.body, [marker]);
  } finally {
    redact.mockRestore();
    now.mockRestore();
    await f.close();
  }
}, 30_000);

/** Observe the main file, sidecars and published audit files around a read-only request. */
function costDiskState(dbPath: string, auditDir: string) {
  const db = new Database(dbPath, { readonly: true });
  let version: unknown;
  try {
    version = db.query("PRAGMA user_version").get();
  } finally {
    db.close();
  }
  const disk = (directory: string) =>
    readdirSync(directory, { encoding: "utf8", recursive: true })
      .sort()
      .map((relativePath) => {
        const path = join(directory, relativePath);
        const stat = statSync(path, { bigint: true });
        return {
          path,
          mtime: stat.mtimeNs,
          bytes: stat.isFile() ? readFileSync(path) : null,
        };
      });
  return { version, ledger: disk(dirname(dbPath)), audit: disk(auditDir) };
}

test("C05 Observatory reads parent costs and historical ledgers with the existing public fields", async () => {
  const f = fixture();
  const now = spyOn(Date, "now").mockReturnValue(clock);
  try {
    const marker = "fixture-parent-cost-token";
    const id = "priced-parent";
    const title = "Parent work --api-key " + marker;
    const open = (task: string, text: string, parent?: string) =>
      auditCommand(f.alpha.path, f.env, [
        "ledger",
        "open",
        task,
        "--title",
        text,
        "--endpoint",
        "local",
        "--session-id",
        task + "-session",
        ...(parent ? ["--parent", parent] : []),
      ]);
    open(id, title);
    open("priced-child", "Child work", id);
    for (const task of [id, "priced-child"]) f.created(task, timestamp(0));
    f.put(id + "-session", "model-fixture-a", rootTokens);
    f.put("priced-child-session", "model-fixture-b", childTokens);
    f.archive(id);
    f.archive("priced-child");

    const historical = f.workspace("historical", { missing: true });
    taskWithSession(f.bravo.ledger!, id);
    withLegacyLedger(f.bravo.path, () => {
      const db = new Database(f.bravo.dbPath, { readonly: true });
      try {
        writeFixtureFile(historical.dbPath, db.serialize());
      } finally {
        db.close();
      }
    });
    const historyDb = new Database(historical.dbPath, { create: false });
    try {
      historyDb.exec("PRAGMA journal_mode=DELETE");
    } finally {
      historyDb.close();
    }
    const historicAudit = join(historical.path, ".workbench/audit", id);
    writeFixtureFile(join(historical.path, ".workbench/models.toml"), f.read(f.config));
    writeFixtureFile(join(historicAudit, "summary.json"), f.read(f.archivePath(id)));
    chmodSync(historicAudit, 0o700);
    chmodSync(dirname(historicAudit), 0o700);
    chmodSync(join(historicAudit, "summary.json"), 0o600);
    f.registry();

    const readOnlyState = () => [
      costDiskState(f.alpha.dbPath, dirname(dirname(f.archivePath(id)))),
      costDiskState(historical.dbPath, dirname(historicAudit)),
    ];
    const before = readOnlyState();
    expect(before.map(({ version }) => version)).toEqual([{ user_version: 7 }, { user_version: 6 }]);

    const server = f.start();
    const cli = f.cli("--task", id);
    expect(cli.rollup).toMatchObject({
      parent: { task_id: id, usage: { total_tokens: 130 } },
      children: [{ task_id: "priced-child", usage: { total_tokens: 50 } }],
      total: { usage: { total_tokens: 180 } },
    });
    noMarkers(JSON.stringify(cli), [marker]);
    const parentHttp = await f.json<Report>(server, taskCost(id));
    expectPublicTaskCost(parentHttp);
    const { usage_entries: _entries, ...expected } = legacyTaskCost(cli);
    expect<unknown>(parentHttp).toEqual(publicCost(expected));
    expect(parentHttp.usage?.total_tokens).toBe(130);
    expect(parentHttp.estimated_cost).toBeCloseTo(0.0003, 12);

    const detail = await f.json<{ task: { title: string } }>(server, taskPath("alpha", id));
    expect(detail.task.title).toContain("Parent work");
    noMarkers(JSON.stringify(detail), [marker]);

    const historicalTask = await f.json<Report>(server, taskPath("historical", id) + "/cost");
    expect(historicalTask).toEqual(parentHttp);
    const instances = await Promise.all(
      ["alpha", "historical"].map((workspace) =>
        f.json<Report>(server, instancePath(workspace) + "/cost?days=all"),
      ),
    );
    for (const [index, report] of instances.entries()) {
      const isParentInstance = index === 0;
      expectPublicTaskCost(report);
      expect(report.coverage).toMatchObject({
        matched_tasks: isParentInstance ? 2 : 1,
        readable_summaries: isParentInstance ? 2 : 1,
      });
      expect(report.usage?.total_tokens).toBe(isParentInstance ? 180 : 130);
      expect(report.estimated_cost).toBeCloseTo(isParentInstance ? 0.00046 : 0.0003, 12);
      noMarkers(JSON.stringify(report), [marker]);
    }
    noMarkers(JSON.stringify([parentHttp, historicalTask]), [marker]);
    expect(readOnlyState()).toEqual(before);
    expect(existsSync(f.calls)).toBe(false);
  } finally {
    now.mockRestore();
    await f.close();
  }
}, 30_000);
