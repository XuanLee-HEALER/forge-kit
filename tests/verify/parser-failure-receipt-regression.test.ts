import { expect, test } from "bun:test";
import { readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { bootstrap } from "../helpers/sandbox";
import { create } from "../helpers/verification-waiver";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { readiness } from "../helpers/evidence-fixture";

test("T17 missing parser preserves real failures and dependency blocks without qualifying as a pass", () => {
  withLifecycle(bootstrap, (f) => {
    const configPath = ".workbench/workbench.yaml";
    const config = parse(f.s.read(configPath));
    const baselineFailure = join(f.s.root, "baseline-fail");
    const parser = "fixture-missing-parser";
    config.extensions.actions.baseline.argv[2] = config.extensions.actions.baseline.argv[2].replace(
      "code = 19",
      `code = existsSync(${JSON.stringify(baselineFailure)}) ? 19 : 0`,
    );
    config.extensions.actions.parser = { purpose: "parse", argv: [parser] };
    config.extensions.stages.baseline.failure_parser = "parser";
    config.extensions.stages.dependent = { action: "compile", depends_on: ["baseline"] };
    config.extensions.verification.stages = ["compile", "baseline", "dependent", "integration"];
    f.s.privateFile(configPath, stringify(config));
    const t = f.open(f.initRepo("service"), "missing-parser-failure");
    t.review();

    // A missing parser cannot turn otherwise successful commands into valid evidence.
    const verify = () => f.call("verify", "--task", t.id, "--repo", t.repo.name, "--mode", "all", "--json");
    const preview = f.call(
      "verify",
      "--task",
      t.id,
      "--repo",
      t.repo.name,
      "--mode",
      "all",
      "--plan",
      "--json",
    );
    expect(preview.code).toBe(0);
    const planned = JSON.parse(preview.out).stages;
    expect(planned.map((row: { non_inherited_reason?: string }) => row.non_inherited_reason)).toEqual(
      Array(4).fill("policy_or_execution_changed"),
    );
    const initial = verify();
    refusal(initial, /fixture-missing-parser/);
    expect(f.trace()).toEqual(["compile:0", "baseline:0", "compile:0", "integration:0"]);
    const blockedGate = readiness(f, t);
    expect(blockedGate.ready).toBe(false);
    expect(blockedGate.missing.join("\n")).not.toContain("Required verification stages not executed:");
    expect(
      t.evidence().filter(({ receipt }) => receipt.kind === "verify" && receipt.status === "pass"),
    ).toEqual([]);

    writeFileSync(baselineFailure, "fail");
    writeFileSync(f.failureFlag, "fail");
    const offset = f.trace().length;
    const failed = verify();
    refusal(failed, /fixture-missing-parser/);
    expect(f.trace().slice(offset)).toEqual(["compile:0", "baseline:19", "integration:23"]);
    expect(failed.out + failed.err).toContain("PASS 9 tests");
    expect(failed.out + failed.err).toContain("INTEGRATION executed");
    const receipt = t.evidence().at(-1)!;
    expect(receipt.receipt).toMatchObject({
      kind: "verify",
      status: "fail",
      meta: {
        stages: [
          { stage: "compile", exit_code: 0 },
          { stage: "baseline", exit_code: 19 },
          { stage: "integration", exit_code: 23 },
        ],
        blocked_stages: [{ id: "dependent", reason: "dependency_failed", blocked_by: ["baseline"] }],
      },
    });
    const resultRows = JSON.parse(failed.out).results;
    for (const row of receipt.receipt.meta.stages) {
      expect(row.non_inherited_reason).toBe("policy_or_execution_changed");
      const visible = resultRows.find((result: { stage: string }) => result.stage === row.stage);
      expect(visible.non_inherited_reason).toBe(row.non_inherited_reason);
      expect(visible.non_inherited_detail).toBe(row.non_inherited_detail);
    }
    for (const row of receipt.receipt.meta.blocked_stages) {
      expect(row).not.toHaveProperty("non_inherited_reason");
      expect(row).not.toHaveProperty("non_inherited_detail");
    }
    for (const [index, output] of [
      [1, "PASS 9 tests"],
      [2, "INTEGRATION executed"],
    ] as const) {
      expect(readFileSync(receipt.receipt.meta.stages[index].log_path, "utf8")).toContain(output);
    }
    const gate = readiness(f, t);
    expect(gate.ready).toBe(false);
    expect(
      gate.missing.filter((entry) => entry.includes("Required verification stages not executed:")),
      JSON.stringify(gate),
    ).toEqual([expect.stringMatching(/Required verification stages not executed: dependent$/)]);
    const history = withReadLedger(realpathSync(f.s.work), (ledger) =>
      projectTask(ledger, t.id),
    ).verification;
    for (const result of [
      { stage: "compile", status: "pass" },
      { stage: "baseline", status: "fail" },
      { stage: "integration", status: "fail" },
      { stage: "dependent", status: "blocked", summary: "dependency_failed", blocked_by: ["baseline"] },
    ]) {
      expect(history).toContainEqual(expect.objectContaining({ seq: receipt.seq, ...result }));
    }
    // The parser failure must not invalidate another stage's independent failure log.
    refusal(create(f, t, t.repo, "baseline"), /matching fingerprint|failure_parser/i);
    const waiver = success(create(f, t, t.repo, "integration"));
    expect(waiver).toMatchObject({ status: "PENDING", failure_seq: receipt.seq });
    expect(readiness(f, t)).toMatchObject({ ready: false });

    writeFileSync(join(f.s.bin, parser), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    rmSync(baselineFailure);
    rmSync(f.failureFlag);
    const recovery = f.trace().length;
    expect(success(t.verify()).reused).not.toBe(true);
    expect(f.trace().slice(recovery)).toEqual(["compile:0", "baseline:0", "compile:0", "integration:0"]);
    expect(readiness(f, t)).toMatchObject({ ready: true });
  });
}, 60_000);
