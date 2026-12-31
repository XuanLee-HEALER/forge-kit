import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";
import { changeSelectionFixture } from "./change-selection-fixture";
import { assertIsolated, expectFetches, gitProbe, gitTrace } from "./isolated-base-fixture";

const selected = "tests/affected.test.ts";
const unrelated = "tests/unrelated.test.ts";
const mapping = "scripts/test-affected-domains.ts";
const selectorFiles = [
  "scripts/test-affected.ts",
  mapping,
  "src/git/changed-paths.ts",
  "src/git/git.ts",
  "src/shared/read-observer.ts",
];
const runnerFiles = [
  "scripts/test-all.ts",
  "scripts/test-suite-plan.ts",
  "scripts/test-suite-weights.ts",
  "scripts/test-suite-scheduling.ts",
  "scripts/test-environment.ts",
  "tests/helpers/git-tool.ts",
];
const scripts = JSON.parse(readFileSync(join(kit, "package.json"), "utf8")).scripts;
const packageText = (version: string, dependencies?: object) =>
  JSON.stringify({
    version,
    scripts: { "test:affected": scripts["test:affected"], "test:all": scripts["test:all"] },
    ...(dependencies && { dependencies }),
  });
const kitText = (version: string, extra = "") => '[kit]\nversion = "' + version + '"\n' + extra;

for (const fault of ["versions", "package.json", "kit.toml", "bun.lock", "mapping"] as const) {
  for (const realRunner of fault === "versions" || fault === "package.json" || fault === "kit.toml"
    ? [false, true]
    : [false]) {
    test("S01/S02/S04 true isolated affected runner: " + fault + "; real=" + realRunner, () => {
      const f = changeSelectionFixture();
      try {
        const trace = gitTrace(f.s);
        const runnerTrace = join(f.s.root, "runner.jsonl");
        const output = join(f.s.root, "selector.json");
        const baseline: Record<string, string> = {
          ".gitignore": "/node_modules/\n",
          "package.json": packageText("1.0.0"),
          "kit.toml": kitText("1.0.0"),
          "src/sample.ts": "export const value = 1;\n",
          [selected]: `import {test,expect} from "bun:test"; import {appendFileSync} from "node:fs"; import {value} from "../src/sample"; test("affected",()=>{expect(value).toBeGreaterThan(0); appendFileSync(${JSON.stringify(runnerTrace)},JSON.stringify(${JSON.stringify(selected)})+"\\n")});`,
          [unrelated]: `import {test} from "bun:test"; import {appendFileSync} from "node:fs"; test("unrelated",()=>appendFileSync(${JSON.stringify(runnerTrace)},JSON.stringify(${JSON.stringify(unrelated)})+"\\n"));`,
          ...(fault === "mapping"
            ? {
                "tests/guard/probe.test.ts": "// guard fixture",
                "tests/hooks/probe.test.ts": "// hooks fixture",
              }
            : {}),
        };
        for (const path of [...selectorFiles, ...(realRunner ? runnerFiles : [])])
          baseline[path] = readFileSync(join(kit, path), "utf8");
        if (!realRunner)
          baseline["scripts/test-all.ts"] =
            `import {appendFileSync} from "node:fs"; appendFileSync(${JSON.stringify(runnerTrace)},JSON.stringify(process.argv.slice(2))+"\\n");`;
        const r = f.repo("app", baseline, (dir) => {
          if (fault === "mapping") {
            f.write(
              dir,
              mapping,
              baseline[mapping].replace(
                '= [\n  [["src/rex"]',
                '= [\n  [["src/fixture"], ["guard"]],\n  [["src/rex"]',
              ),
            );
            return f.commit(dir, "mapping addition", [mapping]);
          }
          f.write(
            dir,
            "package.json",
            packageText("1.0.1", fault === "package.json" ? { example: "1.0.0" } : undefined),
          );
          f.write(dir, "kit.toml", kitText("1.0.1", fault === "kit.toml" ? 'description = "changed"\n' : ""));
          f.write(dir, "src/sample.ts", "export const value = 2;\n");
          if (fault === "bun.lock") f.write(dir, "bun.lock", "fixture lock\n");
          return f.commit(dir, "candidate", [
            "package.json",
            "kit.toml",
            "src/sample.ts",
            ...(fault === "bun.lock" ? ["bun.lock"] : []),
          ]);
        });
        const prepare = [
          "bun",
          "-e",
          `import {mkdirSync,symlinkSync} from "node:fs"; import {join} from "node:path"; mkdirSync("node_modules",{recursive:true}); for (const name of ["commander","typescript"]) symlinkSync(join(${JSON.stringify(kit)},"node_modules",name),join("node_modules",name));`,
        ];
        const probe = gitProbe(
          f.s,
          "package.json",
          [],
          `const result=Bun.spawnSync(["bun","run","test:affected"]); await Bun.write(${JSON.stringify(output)},JSON.stringify({stdout:result.stdout.toString(),stderr:result.stderr.toString()})); process.exit(result.exitCode);`,
        );
        f.configure([{ id: "check", argv: probe.argv }], { prepare: ["prepare"] }, prepare);
        f.open([r]);
        f.checkPass(f.verify(r, "--isolated", "--mode", "all"));
        expect(probe.rows()).toHaveLength(1);
        assertIsolated(
          probe.rows()[0],
          r,
          f.s.git(r.dir, "diff", "--name-only", r.base, r.head),
          baseline["package.json"],
        );
        expectFetches(trace.fetches(), r.dir, r.head, r.base);
        const calls = () =>
          readFileSync(runnerTrace, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
        const { stdout, stderr } = JSON.parse(readFileSync(output, "utf8")) as {
          stdout: string;
          stderr: string;
        };
        const contents = stdout + stderr;
        if (fault === "versions") {
          expect(calls()).toEqual(realRunner ? [selected] : [[selected]]);
          expect(contents).not.toContain("running test:all");
        } else if (fault === "mapping") {
          expect(calls()).toEqual([["tests/guard/probe.test.ts"]]);
          expect(contents).not.toContain("running test:all");
          // A separate worktree run executes the same selector with the same manifest.
          f.s.ok(prepare, r.dir);
          writeFileSync(runnerTrace, "");
          f.checkPass(f.verify(r, "--mode", "all"));
          expect(calls()).toEqual([["tests/guard/probe.test.ts"]]);
        } else {
          expect(calls().toSorted()).toEqual(realRunner ? [selected, unrelated].sort() : [[]]);
          expect(contents).toContain(fault);
          if (fault !== "bun.lock") expect(contents).toContain("changed beyond its version");
          expect(contents).toContain("running test:all");
          expect(stderr).toContain(fault);
          if (fault !== "bun.lock") expect(stderr).toContain("changed beyond its version");
          expect(stderr).toContain("running test:all");
        }
      } finally {
        f.s.cleanup();
      }
    }, 60000);
  }
}
