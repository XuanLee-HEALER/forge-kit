import { expect, test } from "bun:test";
import { existsSync, symlinkSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { readiness } from "../helpers/evidence-fixture";
import { refusal, withLifecycle } from "../helpers/lifecycle-fixture";
import { kit } from "../helpers/sandbox";

const candidate = join(kit, "bin/forge");
const configPath = ".workbench/workbench.yaml";
type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Hygiene = { code: string; repo: string; stage?: string; reason: string; suggestion: string };

function harness(repos: string[]) {
  return {
    repos,
    description: "Shared verification fixture",
    entrypoint: "fixture-harness.ts",
    lifecycle: { setup: ["bun", "fixture-harness.ts"] },
    drift_policy: "forge-git-drift",
    cleanup_guarantee: "lease-manifest",
    docs: "fixture-harness.md",
  };
}

function register(f: Fixture, repos: string[]) {
  for (const repo of repos) {
    f.initRepo(repo);
    f.s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
  }
  f.s.privateFile("fixture-harness.ts", "throw Error('must not execute');");
  f.s.privateFile("fixture-harness.md", "# Fixture\n");
  const config = parse(f.s.read(configPath));
  config.repos = repos;
  return config;
}

function doctor(f: Fixture): Hygiene[] {
  const report = f.json("doctor", ".", "--json");
  expect(report.ok).toBe(true);
  const hygiene = report.verification_hygiene as Hygiene[];
  expect(Array.isArray(hygiene)).toBe(true);
  const text = f.s.ok([f.s.forge, "doctor", "."]);
  for (const issue of hygiene) {
    for (const field of [issue.code, issue.repo, issue.reason, issue.suggestion]) {
      expect(field).toMatch(/\S/);
      expect(text).toContain(field);
    }
    if (issue.stage) expect(text).toContain(issue.stage);
  }
  return hygiene;
}

test("D01/D02 doctor scopes thresholds, stage globs and missing harness warnings, then clears repairs", () => {
  withLifecycle(candidate, (f) => {
    const config = register(f, ["service", "sibling", "single", "partial"]);
    const ext = config.extensions;
    ext.stages.compile.when_globs = ["src/**"];
    ext.stages.baseline.exclude_globs = ["docs/**"];
    ext.stages.integration.timeout_ms = 1000;
    ext.verification = {
      timeout_ms: 600000,
      stages: ["compile", "baseline"],
      repos: {
        service: { required_evidence: ["staging"] },
        sibling: { timeout_ms: 599999, required_evidence: ["staging"] },
        single: { stages: ["compile"] },
        partial: { stages: ["compile", "integration"] },
      },
    };
    ext.harnesses = { shared: harness(["sibling"]) };
    const save = () => f.s.privateFile(configPath, stringify(config));
    save();
    const issues = doctor(f);
    const subjects = (code: string) =>
      issues.filter((issue) => issue.code === code).map(({ repo, stage }) => [repo, stage ?? null]);
    expect(subjects("coarse_stage_timeout")).toEqual([["service", null]]);
    expect(subjects("unscoped_stage")).toEqual([["partial", "integration"]]);
    expect(subjects("missing_harness_for_required_evidence")).toEqual([["service", null]]);
    expect(subjects("recent_slow_or_timeout_stage")).toEqual([]);
    ext.stages.compile.timeout_ms = 1000;
    ext.stages.integration.when_globs = ["src/**"];
    ext.harnesses.shared.repos.push("service");
    save();
    expect(doctor(f)).toEqual([]);
  });
}, 30_000);

test("H01/H02 harness filtering and validation, including file, symlink and lifecycle boundaries", () => {
  withLifecycle(candidate, (f) => {
    const config = register(f, ["service", "sibling"]);
    const { s } = f;
    s.privateFile("service/local.ts", "export {};");
    const outside = s.privateFile("../outside", "private fixture");
    symlinkSync(outside, join(s.work, "escaped"));
    const shared = harness(["service", "sibling"]);
    const local = { ...harness(["service"]), entrypoint: "local.ts", lifecycle: { teardown: ["true"] } };
    const save = (value: unknown = shared) =>
      s.privateFile(
        configPath,
        stringify({
          ...config,
          extensions: { ...config.extensions, harnesses: { shared: value, local } },
        }),
      );
    const show = (...args: string[]) => f.json("instance", "show", "harnesses", ...args, "--json");
    save();
    expect(show()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "shared", kind: "harness", value: shared }),
        expect.objectContaining({ id: "local", kind: "harness", value: local }),
      ]),
    );
    expect(
      show("service")
        .map((h: { id: string }) => h.id)
        .sort(),
    ).toEqual(["local", "shared"]);
    expect(show("sibling").map((h: { id: string }) => h.id)).toEqual(["shared"]);
    doctor(f);
    for (const [drift_policy, cleanup_guarantee] of [
      ["forge-git-drift", "lease-manifest"],
      ["ancestor-and-diff", "idempotent"],
      ["exact", "manual"],
    ]) {
      const value = { ...shared, drift_policy, cleanup_guarantee };
      save(value);
      expect(show("sibling")[0].value).toEqual(value);
    }
    for (const [field, value] of [
      ["repos", []],
      ["repos", ["unregistered"]],
      ["description", undefined],
      ["description", " "],
      ["entrypoint", ""],
      ["entrypoint", "missing"],
      ["entrypoint", "service"],
      ["entrypoint", outside],
      ["entrypoint", "../outside"],
      ["entrypoint", "escaped"],
      ["docs", ""],
      ["docs", "missing"],
      ["docs", "service"],
      ["docs", outside],
      ["docs", "../outside"],
      ["docs", "escaped"],
      ["lifecycle", {}],
      ["lifecycle", { setup: [] }],
      ["lifecycle", { setup: [" "] }],
      ["lifecycle", { setup: "true" }],
      ["lifecycle", { stage: [42] }],
      ["drift_policy", "unsupported"],
      ["cleanup_guarantee", "unsupported"],
    ] as const) {
      save({ ...shared, [field]: value });
      refusal(f.call("instance", "show", "harnesses", "--json"), new RegExp(field));
      const report = f.call("doctor", ".", "--json");
      expect(report.code, field).not.toBe(0);
      expect(report.out + report.err).toContain(field);
    }
    save("invalid");
    refusal(f.call("instance", "show", "harnesses", "--json"), /harness|shared/i);
    save();
    expect(show("sibling")[0].value).toEqual(shared);
    doctor(f);
  });
}, 60_000);

test("H03 lifecycle declarations never execute or substitute for required evidence", () => {
  withLifecycle(candidate, (f) => {
    f.configure({ passes: true });
    const { s } = f;
    const repo = f.initRepo("service");
    s.privateFile(".workbench/repos/service.md", "# Fixture\n");
    s.privateFile("fixture-harness.ts", "export {};");
    s.privateFile("fixture-harness.md", "# Fixture\n");
    const config = parse(s.read(configPath));
    const names = ["setup", "stage", "teardown"];
    const markers = names.map((name) => join(s.root, name));
    config.extensions.harnesses = {
      shared: {
        ...harness(["service"]),
        lifecycle: Object.fromEntries(
          names.map((name, index) => [
            name,
            ["bun", "-e", `Bun.write(${JSON.stringify(markers[index])}, 'executed')`],
          ]),
        ),
      },
    };
    config.extensions.verification.required_evidence = ["staging"];
    s.privateFile(configPath, stringify(config));
    const task = f.open(repo, "harness-fixture");
    s.ok([s.forge, "instance", "contract", "harnesses"]);
    f.json("instance", "show", "harnesses", "service", "--json");
    doctor(f);
    const plan = f.call("verify", "--task", task.id, "--repo", repo.name, "--plan", "--json");
    expect(plan.code, plan.out + plan.err).toBe(0);
    const run = task.verify();
    expect(run.code, run.out + run.err).toBe(0);
    expect(readiness(f, task).required_evidence).toContainEqual(
      expect.objectContaining({ kind: "staging", status: "missing" }),
    );
    task.unready(/staging/i);
    expect(markers.map(existsSync)).toEqual([false, false, false]);
  });
}, 30_000);

test("D03/D04 doctor attributes historical thresholds and timeout to actual stages and scans only recent receipts", () => {
  withLifecycle(candidate, (f) => {
    const { s } = f;
    f.configure({ passes: true });
    const repo = f.initRepo("service");
    f.initRepo("sibling");
    const cfg = parse(s.read(configPath));
    const ext = cfg.extensions;
    ext.verification = {
      stages: ["compile", "baseline"],
      timeout_ms: 600000,
      repos: { service: { stages: ["compile", "integration"], required_evidence: ["staging"] } },
    };
    ext.stages.integration.timeout_ms = 50;
    ext.actions.integration.argv = ["bun", "-e", "await Bun.sleep(1000)"];
    const save = () => s.privateFile(configPath, stringify(cfg));
    save();
    const task = f.open(repo, "history-fixture");
    const run = task.verify();
    expect(run.code, run.out + run.err).not.toBe(0);
    expect(task.evidence().at(-1)?.receipt.meta.stages).toContainEqual(
      expect.objectContaining({
        stage: "integration",
        termination: expect.stringMatching(/timeout|timed out/i),
      }),
    );
    const codes = () => doctor(f).map((issue) => issue.code);
    expect(new Set(codes())).toEqual(
      new Set([
        "coarse_stage_timeout",
        "unscoped_stage",
        "missing_harness_for_required_evidence",
        "recent_slow_or_timeout_stage",
      ]),
    );

    // Historical compatibility rows are confined to this disposable ledger. Preserve
    // the event chain and vary only the old receipt duration fields.
    function appendHistory(
      stages: object[],
      count = 1,
      overrides: {
        actor?: string;
        repo?: string | null;
        event_type?: string;
        source?: string;
        kind?: string;
      } = {},
    ) {
      const ledger = new Ledger(s.work);
      try {
        for (let index = 0; index < count; index++) {
          appendEventInTx(ledger.db, {
            task_id: task.id,
            event_type: overrides.event_type ?? "EVIDENCE_CAPTURED",
            actor: overrides.actor ?? "tool",
            repo: overrides.repo === undefined ? repo.name : overrides.repo,
            branch: repo.branch,
            sha: repo.head(),
            payload: {
              kind: overrides.kind ?? "verify",
              source: overrides.source ?? "tool",
              status: "pass",
              meta: { stages, duration_ms: 999999 },
            },
          });
        }
      } finally {
        ledger.closeDb();
      }
    }
    appendHistory([
      { stage: "above", exit_code: 0, duration_ms: 300001 },
      { stage: "equal", exit_code: 0, duration_ms: 300000 },
      { stage: "below", exit_code: 0, duration_ms: 299999 },
      { stage: "legacy", exit_code: 0 },
      { stage: "reused", exit_code: 0, duration_ms: 999999, reused: true },
    ]);
    appendHistory([{ stage: "above", exit_code: 0, duration_ms: 310000 }]);
    appendHistory([{ stage: "healthy", exit_code: 0, duration_ms: 1 }], 47);
    const ignored = [{ stage: "ignored", exit_code: 1, duration_ms: 999999 }];
    appendHistory(ignored, 1, { actor: "operator" });
    appendHistory(ignored, 1, { repo: null });
    appendHistory(ignored, 1, { kind: "test" });
    appendHistory(ignored, 1, { source: "manual" });
    appendHistory(ignored, 1, { event_type: "EVIDENCE_ADVANCED" });
    const snapshot = (directory: string) => {
      const root = join(s.work, directory);
      return readdirSync(root, { recursive: true, encoding: "utf8" })
        .sort()
        .filter((name) => !name.endsWith("-shm"))
        .map((name) => [
          name,
          statSync(join(root, name)).isFile()
            ? new Bun.CryptoHasher("sha256").update(readFileSync(join(root, name))).digest("hex")
            : "directory",
        ]);
    };
    const before = [task.events(), snapshot(".workbench/ledger"), snapshot(".workbench/runs")];
    const recent = () => doctor(f).filter((issue) => issue.code === "recent_slow_or_timeout_stage");
    expect(recent().map(({ repo, stage, reason }) => [repo, stage, reason])).toEqual([
      ["service", "above", "Stage took 310000 ms in a recent verification receipt."],
      ["service", "equal", "Stage took 300000 ms in a recent verification receipt."],
      ["service", "integration", "Stage timed out in a recent verification receipt."],
    ]);
    expect([task.events(), snapshot(".workbench/ledger"), snapshot(".workbench/runs")]).toEqual(before);
    appendHistory([{ stage: "healthy", exit_code: 0, duration_ms: 1 }]);
    expect(recent().map(({ stage }) => stage)).toEqual(["above", "equal"]);
    appendHistory([{ stage: "healthy", exit_code: 0, duration_ms: 1 }]);
    expect(recent().map(({ stage }) => stage)).toEqual(["above"]);

    ext.stages.compile.timeout_ms = 1000;
    ext.stages.integration.timeout_ms = 1000;
    ext.actions.integration.argv = ["bun", "-e", "console.log('healthy')"];
    for (const stage of Object.values(ext.stages) as { when_globs?: string[] }[])
      stage.when_globs = ["product.txt"];
    s.privateFile("fixture-harness.ts", "export {}");
    s.privateFile("fixture-harness.md", "# Fixture");
    ext.harnesses = { shared: harness(["service"]) };
    save();
    const repaired = task.verify();
    expect(repaired.code, repaired.out + repaired.err).toBe(0);
    appendHistory([{ stage: "healthy", exit_code: 0, duration_ms: 1 }], 50);
    expect(doctor(f)).toEqual([]);
  });
}, 30_000);
