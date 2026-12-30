import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";

const stageConfig = [{ id: "A" }, { id: "B" }];

test("T01 effective stage timeout follows stage, repository and global configuration", () => {
  const f = incrementalFixture(["app", "other"]);
  try {
    f.configure(stageConfig, { timeout_ms: 12000, repos: { app: { timeout_ms: 6000 } } });
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 1000;
    });
    const app = f.repo("app");
    const other = f.repo("other");
    f.open([app, other]);
    for (const [r, timeout] of [
      [app, 6000],
      [other, 12000],
    ] as const) {
      const plan = f.checkPass(f.verify(r, "--mode", "all", "--plan", "--json"));
      expect(plan.stages).toEqual([
        expect.objectContaining({ id: "A", timeout_ms: 1000 }),
        expect.objectContaining({ id: "B", timeout_ms: timeout }),
      ]);
      f.run(r, ["A", "B"]);
    }
    for (const value of [0, -1, 1.5, "1000", Infinity]) {
      for (const field of ["global", "repo", "stage"]) {
        f.configure(stageConfig);
        f.edit(({ extensions: { verification, stages } }) => {
          if (field === "global") verification.timeout_ms = value;
          if (field === "repo") verification.repos = { app: { timeout_ms: value } };
          if (field === "stage") stages.A.timeout_ms = value;
        });
        const invalid = f.call("instance", "show", "verification", "app", "--json");
        expect(invalid.code, `${field}: ${value}`).not.toBe(0);
        expect(invalid.err + invalid.out).toContain(field === "stage" ? "A.timeout_ms" : "timeout_ms");
      }
    }
    f.configure(stageConfig);
    const plan = f.checkPass(f.verify(app, "--mode", "all", "--plan", "--json"));
    expect(plan.stages.map((stage: { timeout_ms: number }) => stage.timeout_ms)).toEqual([120000, 120000]);
    f.checkPass(f.verify(app, "--mode", "all", "--no-reuse"));
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T02 timeout and nonzero exit record actual independent durations and stop delayed work", async () => {
  const f = incrementalFixture();
  try {
    const sentinel = join(f.s.root, "late-sentinel");
    const flag = join(f.s.root, "timeout-control");
    writeFileSync(flag, "on");
    const r = f.initial(
      [
        {
          id: "A",
          argvExtra: `if (existsSync(${JSON.stringify(flag)})) { await Bun.sleep(2000); await Bun.write(${JSON.stringify(sentinel)}, "late"); }`,
        },
        { id: "B" },
        { id: "C", argvExtra: `if (existsSync(${JSON.stringify(flag)})) process.exit(37);` },
      ],
      { fail_fast: false },
    );
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 500;
    });
    const result = f.verify(r, "--mode", "all");
    expect(result.code, result.err + result.out).toBe(1);
    const { results } = JSON.parse(result.out);
    const receipt = f.evidence().at(-1)!;
    expect(receipt.status).toBe("fail");
    expect(results.map(({ stage }: { stage: string }) => stage)).toEqual(["A", "B", "C"]);
    expect(receipt.meta.stages).toMatchObject(results);
    const [a, b, c] = results;
    expect(a.termination).toMatch(/timed out/i);
    expect(a.exit_code).not.toBe(0);
    expect(b.exit_code).toBe(0);
    expect(c.exit_code).toBe(37);
    for (const row of results)
      expect(Number.isSafeInteger(row.duration_ms) && row.duration_ms >= 0).toBe(true);
    expect(a.duration_ms).toBeGreaterThanOrEqual(450);
    expect(b.duration_ms).toBeLessThan(a.duration_ms);
    await Bun.sleep(2100);
    expect(existsSync(sentinel)).toBe(false);
    rmSync(flag);
    const corrected = f.checkPass(f.verify(r, "--mode", "all"));
    expect(corrected.results).toContainEqual(
      expect.objectContaining({ stage: "A", exit_code: 0, duration_ms: expect.any(Number) }),
    );
    expect(f.evidence()).toContainEqual(receipt);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T03 stage timeout changes global and stage policy and records zero for nonexecution", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "A", globs: ["a/**"] },
      { id: "B", always: true },
      { id: "C", globs: ["never/**"] },
    ]);
    const first = f.run(r, ["A", "B"]).receipt;
    f.edit(({ extensions }) => {
      extensions.stages.A.timeout_ms = 6000;
    });
    const second = f.run(r, ["A", "B"]).receipt;
    expect(second.meta.policy_sha256).not.toBe(first.meta.policy_sha256);
    const policy = (receipt: typeof first) =>
      (receipt.meta.stages.find(({ stage }) => stage === "A") as Record<string, unknown>)
        .incremental_policy_sha256;
    expect(policy(second)).toMatch(/^[a-f0-9]{64}$/);
    expect(policy(second)).not.toBe(policy(first));
    const third = f.run(r, ["B"]);
    const reused = {
      stage: "A",
      reused: true,
      duration_ms: 0,
      reused_from_seq: second.seq,
      reused_from_sha: second.sha,
    };
    expect(third.output.results).toContainEqual(expect.objectContaining(reused));
    expect(third.receipt.meta.stages).toContainEqual(expect.objectContaining(reused));
    expect(third.output.skipped_stages).toContainEqual(
      expect.objectContaining({ id: "C", reason: "no_matching_changes", duration_ms: 0 }),
    );
    expect(third.receipt.meta.skipped_stages).toContainEqual(
      expect.objectContaining({ id: "C", reason: "no_matching_changes", duration_ms: 0 }),
    );
  } finally {
    f.s.cleanup();
  }
}, 30_000);
