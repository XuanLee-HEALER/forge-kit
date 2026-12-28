import { expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { prepareFixture, verifyPass } from "./prepare-fixture";

// Both actions remain in the effective policy, even while the conditional stage is skipped.
test("T13 Q4 missing input in a configured but unselected stage permits other stages to run", () => {
  const f = prepareFixture({ "check.txt": "present" });
  try {
    const unusedInput = "inputs/conditional.txt";
    const check = { ...f.probe("check", "", "null", "verify"), inputs: ["check.txt"] };
    const conditional = { ...f.probe("conditional", "", "null", "verify"), inputs: [unusedInput] };
    const stages = {
      check: { action: "check" },
      conditional: { action: "conditional", when_globs: ["conditional/**"] },
    };
    f.configure(
      { check, conditional },
      { environment: "isolated", stages: ["check", "conditional"] },
      stages,
    );
    f.open();
    expect(f.git(f.dir, "ls-tree", "HEAD", "--", unusedInput)).toBe("");
    const first = verifyPass(f.verify("--isolated"));
    expect(first.skipped_count).toBe(1);
    expect(f.steps().map(({ id }) => id)).toEqual(["check"]);
    const previousPolicy = f.receipts().at(-1)?.meta.policy_sha256;
    expect(previousPolicy).toMatch(/^[a-f0-9]{64}$/);

    f.file(f.dir, "conditional/change.txt", "selected");
    f.commit(f.dir, "select conditional stage", "conditional/change.txt");
    const refused = f.verify("--isolated");
    expect(refused.code).not.toBe(0);
    expect(refused.out + refused.err).toContain("conditional");
    expect(refused.out + refused.err).toContain(unusedInput);
    expect(f.steps().map(({ id }) => id)).toEqual(["check"]);
    f.expectCleaned();

    f.file(f.dir, unusedInput, "committed input");
    f.commit(f.dir, "supply conditional input", unusedInput);
    verifyPass(f.verify("--isolated"));
    expect(f.steps().map(({ id }) => id)).toEqual(["check", "check", "conditional"]);
    expect(f.receipts().at(-1)?.meta.policy_sha256).not.toBe(previousPolicy);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T13 Q6 preserves the complete relative Unicode input path in preflight refusal", () => {
  const f = prepareFixture();
  try {
    const path = "配置/清单.json";
    const check = { ...f.probe("check", "", "null", "verify"), inputs: [path] };
    f.configure({ check }, { environment: "isolated", stages: ["check"] });
    f.open();
    expect(f.git(f.dir, "ls-tree", "HEAD", "--", path)).toBe("");
    const result = f.verify("--isolated");
    expect(result.code).not.toBe(0);
    const output = result.out + result.err;
    expect(output).toContain("check");
    expect(output).toContain(path);
    for (const privatePath of [f.s.root, realpathSync(f.s.root), f.dir, f.source, f.s.home]) {
      expect(output.includes(privatePath)).toBe(false);
    }
    expect(f.steps()).toEqual([]);
    expect(existsSync(f.s.probeLog)).toBe(false);
    f.expectCleaned();

    f.file(f.dir, path, "{}");
    f.commit(f.dir, "supply Unicode input", path);
    verifyPass(f.verify("--isolated"));
    expect(f.steps().map(({ id }) => id)).toEqual(["check"]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);
