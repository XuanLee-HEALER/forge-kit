import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { expect, test } from "bun:test";
import { existsSync, statSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { evaluatePreToolUse } from "../../src/guard/evaluate";
import { pruneHeavyRuns } from "../../src/ledger/maintenance/heavy-runs";
import { Ledger } from "../../src/ledger/ledger";
import { kit, sandbox } from "../helpers/sandbox";

const cli = join(kit, "src/bin/cli.ts");

test("heavy-runs retains a local report repository with an origin and removes an independent clone", () => {
  const s = sandbox();
  try {
    s.fresh();
    const task = "clone-retention-fixture";
    const ledger = (...args: string[]) => JSON.parse(s.ok(["bun", cli, "ledger", ...args]));
    ledger("open", "--id", task, "--title", task, "--endpoint", "investigation");
    ledger("close", task, "--no-archive");

    const scope = `.workbench/runs/${task}`;
    const local = `${scope}/local`;
    const clone = `${scope}/clone`;
    const report = `${local}/report.md`;
    const origin = join(s.root, "origin");
    s.privateFile("../origin/fixture.bin", "tracked data\n");
    s.git(origin, "init", "-b", "main");
    s.git(origin, "add", "--", "fixture.bin");
    s.git(
      origin,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );
    s.privateFile(report, "local report\n");
    s.git(join(s.work, local), "init", "-b", "main");
    s.git(join(s.work, local), "remote", "add", "origin", origin);
    s.git(s.work, "clone", "--no-hardlinks", origin, join(s.work, clone));

    const preview = ledger("prune", "--heavy-runs");
    expect(preview.candidates).toEqual([clone]);
    expect(preview.retained).toContain(report);
    expect(s.read(`${clone}/fixture.bin`)).toBe("tracked data\n");

    const applied = ledger("prune", "--heavy-runs", "--apply");
    expect(applied.deleted).toEqual([clone]);
    expect(applied.failed).toEqual([]);
    expect(s.read(report)).toBe("local report\n");
    expect(s.git(join(s.work, local), "remote", "get-url", "origin").trim()).toBe(origin);
    expect(existsSync(join(s.work, clone))).toBe(false);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("Guard denies copy commands that can overwrite a frozen test descendant", () => {
  const s = sandbox();
  try {
    s.fresh();
    s.privateFile(".workbench/workbench.yaml", 'repos: ["."]\nledger:\n  enabled: true\n');
    const frozen = "tests/frozen.test.ts";
    s.privateFile(frozen, "original\n");
    s.privateFile("src/frozen.test.ts", "replacement\n");
    s.git(s.work, "init", "-b", "main");
    s.git(s.work, "add", "--", frozen);
    s.git(
      s.work,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Fixture",
    );

    const task = "copy-lock-fixture";
    const ledger = (...args: string[]) => s.ok(["bun", cli, "ledger", ...args]);
    ledger(
      "open",
      task,
      "--title",
      task,
      "--repo",
      ".",
      "--branch",
      "main",
      "--endpoint",
      "local",
      "--depth",
      "full",
    );
    for (const file of ["ssot.md", "tech-spec.md", "test-spec.md"]) {
      s.privateFile(
        `.workbench/specs/${task}/${file}`,
        "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
    }
    confirmFixtureSpec(s.work, task);
    ledger("freeze", task, "--lock-tests", "tests/*.test.ts");
    expect(JSON.parse(ledger("spec-status", task)).locked_test_files[`./${frozen}`]).toBeDefined();

    const denial = (command: string) =>
      evaluatePreToolUse(s.work, {
        hook_event_name: "PreToolUse",
        cwd: s.work,
        tool_name: "Bash",
        tool_input: { command },
      });
    expect(denial("ditto src tests/")).toMatch(/冻结.*测试/);
    expect(denial("cp -RT src tests")).toMatch(/冻结.*测试/);
    expect(denial('src=src; cp -RT "$src" tests')).toMatch(/冻结.*测试|写入目标存在动态展开/);
    expect(denial("cp -R src tests/")).toBeNull();
    expect(s.read(frozen)).toBe("original\n");
  } finally {
    s.cleanup();
  }
}, 30_000);

test("Q7 heavy-runs preserves a candidate when a report appears during apply", () => {
  const s = sandbox();
  try {
    s.fresh();
    const task = "late-report-fixture";
    s.ok(["bun", cli, "ledger", "open", "--id", task, "--title", task, "--endpoint", "investigation"]);
    s.ok(["bun", cli, "ledger", "close", task, "--no-archive"]);

    const candidate = `.workbench/runs/${task}/scratch`;
    const size = 256 * 1024 ** 2;
    const payload = s.privateFile(`${candidate}/payload.bin`, "");
    truncateSync(payload, size);
    const report = `${candidate}/final.md`;
    const ledger = new Ledger(s.work);
    try {
      const getTask = ledger.getTask.bind(ledger);
      let reads = 0;
      ledger.getTask = (id) => {
        const state = getTask(id);
        // Introduce the report at the second CLOSED check, after the original apply-time rescan.
        if (id === task && ++reads === 2) s.privateFile(report, "new report\n");
        return state;
      };

      expect(pruneHeavyRuns(ledger, true)).toMatchObject({
        candidates: [candidate],
        failed: [candidate],
        deleted: [],
        estimated_bytes: size,
        deleted_bytes: 0,
      });
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(s.read(report)).toBe("new report\n");
      expect(statSync(payload).size).toBe(size);
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 30_000);
