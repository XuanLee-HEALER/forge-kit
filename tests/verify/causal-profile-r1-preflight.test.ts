import { expect, test } from "bun:test";
import { incrementalFixture } from "./incremental-fixture";

const configPath = ".workbench/workbench.yaml";

test("R1 B-2 CLI names forbidden untracked paths before rejecting a dirty checkout", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check" }], { forbidden_paths: ["raw/**"], prepare: ["prepare"] });
    f.write(r.dir, "raw/untracked.txt", "residual data");
    const result = f.verify(r, "--mode", "all");
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toContain("raw/untracked.txt");
    expect(f.events()).toEqual([]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const scope of ["global", "repository"]) {
  test(`R1 Q1-2 rejects YAML profile keys that collapse to one name (${scope})`, () => {
    const f = incrementalFixture();
    try {
      const profiles = { firstKey: { stages: ["check"] }, secondKey: { stages: ["smoke"] } };
      const r = f.initial([{ id: "check" }, { id: "smoke" }], {
        ...(scope === "global" ? { profiles } : { repos: { app: { profiles } } }),
      });
      const valid = f.s.read(configPath).replace("firstKey:", '"1":');
      f.s.privateFile(configPath, valid.replace("secondKey:", "01:"));
      const result = f.verify(r, "--mode", "all", "--profile", "1");
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain("profiles");
      expect(f.events()).toEqual([]);
      f.s.privateFile(configPath, valid);
      f.run(r, ["check"], "--profile", "1");
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("R1 Q1-3 doctor reports declared inputs even when an action executable is absent", () => {
  const f = incrementalFixture();
  try {
    f.initial([{ id: "check" }, { id: "named", inputs: ["missing-named.txt"] }], {
      stages: ["check"],
      profiles: { acceptance: { stages: ["named"] } },
    });
    f.edit(({ extensions }) => {
      extensions.actions.named.argv[0] = "forge-fixture-nonexistent-executable";
    });
    const result = f.call("doctor", f.s.work, "--json");
    const report = JSON.parse(result.out);
    expect(report.ok).toBe(false);
    const issues = report.issues.map((issue: unknown) => JSON.stringify(issue)) as string[];
    expect(issues.some((row) => row.includes("forge-fixture-nonexistent-executable"))).toBe(true);
    expect(
      issues.some((row) => row.includes("app") && row.includes("named") && row.includes("missing-named.txt")),
    ).toBe(true);
    expect(f.events()).toEqual([]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
