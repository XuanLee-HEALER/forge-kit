import { expect, test } from "bun:test";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { stringify } from "yaml";
import { redactUiValue } from "../../src/instance-registry/response-redaction";
import { measureRuns } from "../../src/ledger/maintenance/heavy-runs";
import { httpFixture, instancePath, openTask, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

type Blueprint = {
  repositories: { repo: string; verification: unknown }[];
  extensions: Record<string, { status: "configured" | "default" }>;
  hooks_trust: { checked: boolean; trustedCount: number; totalCount: number };
  issues: unknown[];
  verification_hygiene: unknown[];
  runs: { total_bytes: number; heaviest_tasks: { task_id: string; bytes: number }[]; incomplete: boolean };
  freshness: { stale: boolean; refreshing: boolean; refreshed_at: string | null };
};

test("N03 blueprint inherits repository verification declarations and matches authoritative doctor diagnostics", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f);
    w.clone();
    const configPath = join(w.workspace.path, ".workbench/workbench.yaml");
    writeFixtureFile(
      configPath,
      stringify({
        name: "gates",
        repos: ["app", "api"],
        ledger: { enabled: true },
        extensions: {
          verification: {
            environment: "isolated",
            stages: ["check"],
            timeout_ms: 3400,
            profiles: { acceptance: { stages: ["check", "suite"] } },
            required_profiles: ["acceptance"],
            repos: {
              api: {
                stages: ["check", "suite"],
                timeout_ms: 7800,
                profiles: { acceptance: { stages: ["check"] } },
              },
            },
          },
          actions: {
            check: { purpose: "verify", argv: ["true"], cwd: "." },
            suite: { purpose: "verify", argv: ["true"], cwd: "." },
          },
          stages: {
            check: {
              action: "check",
              when_globs: ["src/**"],
              exclude_globs: ["src/vendor/**"],
              flaky_retries: 2,
              always: true,
            },
            suite: { action: "suite", depends_on: ["check"], timeout_ms: 5000 },
          },
        },
      }),
    );
    for (const [id, bytes] of [
      ["small-task", 41],
      ["large-task", 107],
    ] as const) {
      openTask(w.ledger, id);
      writeFixtureFile(join(w.workspace.path, ".workbench/runs", id, "fixture.bin"), Buffer.alloc(bytes));
    }
    const measured = measureRuns(w.ledger);
    f.registry();
    const server = f.start();
    const route = instancePath("gates") + "/blueprint";
    const read = () => f.json<Blueprint>(server, route);
    const deadline = performance.now() + 15000;
    let blueprint = await read();
    while (blueprint.freshness.stale || blueprint.freshness.refreshing) {
      if (performance.now() > deadline) throw new Error("Blueprint did not converge");
      await Bun.sleep(25);
      blueprint = await read();
    }
    expect(blueprint.repositories).not.toBeNull();
    const [app, api] = blueprint.repositories;
    expect(app.repo).toBe("app");
    expect(api.repo).toBe("api");
    const check = {
      id: "check",
      depends_on: [],
      when_globs: ["src/**"],
      exclude_globs: ["src/vendor/**"],
      timeout_ms: 3400,
      flaky_retries: 2,
      always: true,
    };
    const suite = {
      id: "suite",
      depends_on: ["check"],
      when_globs: [],
      exclude_globs: [],
      timeout_ms: 5000,
      flaky_retries: 0,
      always: false,
    };
    expect(app.verification).toEqual({
      stages: [check, suite],
      profiles: { acceptance: { stages: ["check", "suite"] } },
      required_profiles: ["acceptance"],
    });
    expect(api.verification).toEqual({
      stages: [{ ...check, timeout_ms: 7800 }, suite],
      profiles: { acceptance: { stages: ["check"] } },
      required_profiles: ["acceptance"],
    });
    expect(blueprint.extensions.verification.status).toBe("configured");
    for (const extension of [
      "engineering",
      "security",
      "harnesses",
      "runtime",
      "runs_cleanup",
      "commit_policy",
      "pr_template",
    ])
      expect(blueprint.extensions[extension].status).toBe("default");
    expect(blueprint.extensions.models.status).toBe("configured");
    expect(blueprint.extensions.ship_policy.status).toBe("configured");
    expect(blueprint.runs.incomplete).toBe(false);
    expect(blueprint.runs.total_bytes).toBe(measured.total);
    expect(blueprint.runs.heaviest_tasks).toEqual(
      measured.tasks.sort((a, b) => b.bytes - a.bytes).slice(0, 5),
    );
    const doctor = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), "doctor", w.workspace.path, "--json"],
      {
        cwd: w.workspace.path,
        env: process.env,
        timeout: 10000,
      },
    );
    expect([0, 1]).toContain(doctor.exitCode);
    const report = JSON.parse(doctor.stdout.toString());
    expect<unknown>(blueprint.issues).toEqual(redactUiValue(report.issues));
    expect<unknown>(blueprint.verification_hygiene).toEqual(redactUiValue(report.verification_hygiene));
    expect(blueprint.hooks_trust).toEqual({
      checked: report.hooks_trust.checked,
      trustedCount: report.hooks_trust.trustedCount,
      totalCount: report.hooks_trust.totalCount,
    });
    const valid = readFileSync(configPath);
    const awaitChanged = async (predicate: (value: Blueprint) => boolean) => {
      const end = performance.now() + 15000;
      do {
        const value = await read();
        if (!value.freshness.stale && !value.freshness.refreshing && predicate(value)) return value;
        await Bun.sleep(25);
      } while (performance.now() < end);
      throw new Error("Blueprint configuration change did not converge");
    };
    writeFixtureFile(configPath, "extensions: [");
    const invalid = await awaitChanged((value) => value.repositories === null);
    expect(invalid.issues).toContainEqual(
      expect.objectContaining({ level: "error", check: "configuration" }),
    );
    writeFixtureFile(configPath, valid);
    const recovered = await awaitChanged((value) => Array.isArray(value.repositories));
    expect(recovered.repositories).toEqual(blueprint.repositories);
    expect(recovered.extensions).toEqual(blueprint.extensions);
  } finally {
    await f.close();
  }
}, 45000);
