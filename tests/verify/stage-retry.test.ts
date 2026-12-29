import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { FullVerificationMeta } from "../../src/verification-contracts/verification-receipt";
import { verificationStageResults } from "../../src/verification-contracts/verification-receipt";
import { incrementalFixture } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
const stages = [{ id: "check" }, { id: "after", dependsOn: ["check"] }];

function configureRetries(f: Fixture, retries: unknown) {
  f.edit(({ extensions }) => {
    if (retries === undefined) delete extensions.stages.check.flaky_retries;
    else extensions.stages.check.flaky_retries = retries;
  });
}

function policy(row: object) {
  const digest = Reflect.get(row, "incremental_policy_sha256");
  expect(digest).toMatch(/^[a-f0-9]{64}$/);
  return digest;
}

test("T15 retry configuration validates placement and integer range and binds both policies", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check" }]);
    const original = f.run(r, ["check"]).receipt;
    configureRetries(f, 0);
    const explicitZero = f.run(r, []).receipt;
    expect(explicitZero.meta.policy_sha256).toBe(original.meta.policy_sha256);
    expect(policy(explicitZero.meta.stages[0])).toBe(policy(original.meta.stages[0]));
    let previous = original;
    for (const retries of [1, 2]) {
      configureRetries(f, retries);
      const next = f.run(r, ["check"]).receipt;
      expect(next.meta.policy_sha256).not.toBe(previous.meta.policy_sha256);
      expect(policy(next.meta.stages[0])).not.toBe(policy(previous.meta.stages[0]));
      previous = next;
    }
    for (const invalid of [true, false, -1, 3, 1.5, "1", null, [], {}]) {
      configureRetries(f, invalid);
      const result = f.verify(r, "--mode", "all");
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toContain("flaky_retries");
    }
    const path = ".workbench/workbench.yaml";
    configureRetries(f, undefined);
    const originalConfig = parse(f.s.read(path));
    for (const placement of ["action", "verification", "delivery", "observe"]) {
      const config = structuredClone(originalConfig);
      if (placement === "action") config.extensions.actions.check.flaky_retries = 1;
      else if (placement === "verification") config.extensions.verification.flaky_retries = 1;
      else {
        config.extensions.actions.extra = { purpose: placement, argv: ["/usr/bin/true"] };
        config.extensions.stages.extra = { action: "extra", flaky_retries: 1 };
      }
      f.s.privateFile(path, stringify(config));
      const result = f.verify(r, "--mode", "all");
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toContain("flaky_retries");
    }
  } finally {
    f.s.cleanup();
  }
}, 60_000);

function attemptScript(f: Fixture) {
  return (
    "const attempt = readFileSync(" +
    JSON.stringify(f.trace) +
    ', "utf8").trim().split("\\n").filter(line => JSON.parse(line).id === id).length;'
  );
}

const scenarios = [
  { retries: undefined, exits: [0], attempts: 1, success: true },
  { retries: 0, exits: [0], attempts: 1, success: true },
  { retries: 0, exits: [7, 0], attempts: 1, success: false },
  { retries: undefined, exits: [7, 0], attempts: 1, success: false },
  { retries: 2, exits: [0], attempts: 1, success: true },
  { retries: 2, exits: [7, 0], attempts: 2, success: true },
  { retries: 2, exits: [7, 8, 0], attempts: 3, success: true },
  { retries: 1, exits: [7, 8, 0], attempts: 2, success: false },
  { retries: 2, exits: [7, 8, 9, 0], attempts: 3, success: false },
  { retries: 1, exits: [7, 0], attempts: 2, success: true },
];

for (const { retries, exits, attempts, success } of scenarios) {
  test("T16–T17 retry limit " +
    retries +
    ", exits " +
    exits.join(", ") +
    ": " +
    attempts +
    " executions", () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "independent" }, ...stages], {
        environment: "isolated",
        prepare: ["prepare"],
      });
      configureRetries(f, retries);
      f.edit(({ extensions }) => {
        extensions.actions.check.argv[2] +=
          "\n" + attemptScript(f) + "\nprocess.exit(" + JSON.stringify(exits) + "[attempt-1] ?? 99);";
      });
      const result = f.verify(r, "--mode", "all", "--isolated");
      expect(result.code, result.err + result.out).toBe(success ? 0 : 1);
      expect(f.events().map(({ id }) => id)).toEqual([
        "prepare",
        "independent",
        ...Array.from({ length: attempts }, () => "check"),
        ...(success ? ["after"] : []),
      ]);
      const receipt = f.evidence().at(-1)!;
      expect(receipt.status).toBe(success ? "pass" : "fail");
      const row = receipt.meta.stages.find(({ stage }) => stage === "check")!;
      expect(row).toMatchObject({ stage: "check", exit_code: exits[attempts - 1] });
      const visible = JSON.parse(result.out).results.find((row: { stage: string }) => row.stage === "check");
      expect(visible.attempts).toBe(Reflect.get(row, "attempts"));
      expect(visible.flaky_recovered).toBe(Reflect.get(row, "flaky_recovered"));
      expect(
        verificationStageResults(
          receipt.meta as unknown as FullVerificationMeta,
          receipt.meta.selected_stages,
          {
            retries: new Map([["check", retries ?? 0]]),
          },
        ),
      ).toEqual(receipt.meta.stages as unknown as ReturnType<typeof verificationStageResults>);
      if (attempts === 1) expect(row).not.toHaveProperty("attempts");
      else expect(row).toHaveProperty("attempts", attempts);
      if (success && attempts > 1) expect(row).toHaveProperty("flaky_recovered", true);
      else expect(row).not.toHaveProperty("flaky_recovered");
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

for (const termination of ["signal", "timeout"]) {
  for (const priorFailure of [false, true]) {
    test("T18 retry stops at " + termination + ", prior ordinary failure " + priorFailure, () => {
      const f = incrementalFixture();
      try {
        const r = f.initial(stages, { timeout_ms: 1200 });
        configureRetries(f, 2);
        f.edit(({ extensions }) => {
          extensions.actions.check.argv[2] +=
            "\n" +
            attemptScript(f) +
            "\n" +
            (priorFailure ? "if (attempt === 1) process.exit(7);" : "") +
            "\n" +
            (termination === "signal" ? 'process.kill(process.pid, "SIGTERM");' : "") +
            "\nawait Bun.sleep(10000);";
        });
        const result = f.verify(r, "--mode", "all");
        expect(result.code, result.err + result.out).toBe(1);
        expect(f.events().map(({ id }) => id)).toEqual(priorFailure ? ["check", "check"] : ["check"]);
        const receipt = f.evidence().at(-1)!;
        expect(receipt.status).toBe("fail");
        const row = receipt.meta.stages[0];
        expect(row).toHaveProperty("termination", expect.any(String));
        if (priorFailure) expect(row).toHaveProperty("attempts", 2);
        else expect(row).not.toHaveProperty("attempts");
        expect(row).not.toHaveProperty("flaky_recovered");
      } finally {
        f.s.cleanup();
      }
    }, 30_000);
  }
}

test("T18 a startup failure remains a startup failure with retries configured", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    configureRetries(f, 2);
    const runner = join(f.s.root, "broken-runner");
    writeFileSync(runner, "#!" + join(f.s.root, "missing-interpreter") + "\nexit 0\n", { mode: 0o755 });
    f.edit(({ extensions }) => {
      extensions.actions.check.argv = [runner];
    });
    const result = f.verify(r, "--mode", "all");
    expect(result.code).toBe(1);
    expect(f.events()).toEqual([]);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "fail",
      meta: { startup_failure: true, failed_phase: "stage check", stages: [] },
    });
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T19 malformed retry witnesses cannot supply readiness or be reused", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check" }]);
    configureRetries(f, 1);
    f.edit(({ extensions }) => {
      extensions.actions.check.argv[2] += "\n" + attemptScript(f) + "\nif (attempt === 1) process.exit(7);";
    });
    f.review(r);
    const good = f.verify(r, "--mode", "all");
    expect(good.code, good.err + good.out).toBe(0);
    const receipt = f.evidence().at(-1)!;
    expect(receipt.meta.stages[0]).toMatchObject({ attempts: 2, flaky_recovered: true });
    expect(f.readiness(r.name).ready).toBe(true);
    const expectation = { retries: new Map([["check", 1]]) };
    expect(
      verificationStageResults(receipt.meta as unknown as FullVerificationMeta, ["check"], expectation),
    ).toEqual(receipt.meta.stages as unknown as ReturnType<typeof verificationStageResults>);
    const restore = f.saveLedger();
    const mutations = [
      { attempts: "2" },
      { attempts: true },
      { attempts: 1 },
      { attempts: 0 },
      { attempts: -1 },
      { attempts: 2.5 },
      { attempts: 3 },
      { attempts: 4 },
      { attempts: undefined },
      { flaky_recovered: undefined },
      { flaky_recovered: false },
      { flaky_recovered: "true" },
      { exit_code: 7 },
      { termination: "timeout" },
    ];
    for (const mutation of mutations) {
      restore();
      const malformed = structuredClone(receipt);
      Object.assign(malformed.meta.stages[0], mutation);
      expect(
        verificationStageResults(malformed.meta as unknown as FullVerificationMeta, ["check"], expectation),
        JSON.stringify(mutation),
      ).toBeUndefined();
      f.appendReceipt(r, malformed);
      expect(f.readiness(r.name).ready, JSON.stringify(mutation)).toBe(false);
    }
    const before = f.events().length;
    expect(f.verify(r, "--mode", "all").code).toBe(0);
    expect(f.events().length).toBe(before + 1);
    expect(f.readiness(r.name).ready).toBe(true);
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T19 historical single executions remain parseable", () => {
  const stages = [{ stage: "check", exit_code: 0 }];
  expect(verificationStageResults({ stages }, ["check"])).toEqual(stages);
});
