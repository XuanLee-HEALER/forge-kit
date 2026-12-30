import { expect, test } from "bun:test";
import { parseDriftNumstat } from "../../src/git/drift-git";
import { parseMergeConflicts } from "../../src/git/drift-merge";
import { selectAffectedTests } from "../../scripts/test-affected";
import { estimatedTestSeconds } from "../../scripts/test-suite-weights";
import { planTestJobs } from "../../scripts/test-suite-plan";
import { kit } from "../helpers/sandbox";

const bytes = (text: string) => new TextEncoder().encode(text);
const tree = "a".repeat(40);

test("numstat preserves exact path and binary semantics, rejects malformed records", () => {
  expect([...parseDriftNumstat(bytes("1\t2\t- leading\n中文\tfile\0-\t-\tbinary\0"))]).toEqual([
    ["- leading\n中文\tfile", { added: 1, deleted: 2 }],
    ["binary", { added: null, deleted: null }],
  ]);
  for (const invalid of [
    "1\t2\tpath",
    "1\t-\tpath\0",
    "-1\t0\tpath\0",
    "9007199254740992\t1\tpath\0",
    "1\t2\tpath\0" + "1\t3\tpath\0",
    "1\t2\t../outside\0",
  ])
    expect(() => parseDriftNumstat(bytes(invalid))).toThrow();
});

test("merge parser preserves path framing, includes rename association, and fails closed", () => {
  const path = "new\t\n中文";
  expect(
    parseMergeConflicts(
      bytes(
        [
          tree,
          path,
          path,
          "",
          "2",
          path,
          "old",
          "CONFLICT (rename/delete)",
          "arbitrary message\n",
          "1",
          "disjoint",
          "Auto-merging",
          "ignored",
          "",
        ].join("\0"),
      ),
      1,
    ),
  ).toEqual([path, "old"].sort());
  expect(parseMergeConflicts(bytes(tree + "\0\0"), 0)).toEqual([]);
  for (const [text, code] of [
    [tree + "\0\0", 1],
    [tree + "\0path\0\0", 0],
    [tree + "\0path\0\0" + "2\0path\0", 1],
    [tree + "\0path\0\0", 128],
  ] as const)
    expect(() => parseMergeConflicts(bytes(text), code)).toThrow();
});

test("drift tests explicitly mapped and scheduled", () => {
  const files = [
    "tests/git/drift.test.ts",
    "tests/git/drift-config.test.ts",
    "tests/git/drift-parsing.test.ts",
  ];
  for (const path of [
    "src/git/drift.ts",
    "src/workbench-ops/wb-git-drift.ts",
    "src/cli/cli-tools.ts",
    "src/verification-contracts/stage-inputs.ts",
  ]) {
    const result = selectAffectedTests(kit, { paths: [path] });
    if (!("files" in result)) throw new Error("Expected scoped selection");
    for (const file of files) expect(result.files).toContain(file);
  }
  const explicitWeights = [10, 15, 2];
  const discovered = new Bun.Glob(
    "tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  ).scanSync(kit);
  const plan = planTestJobs(discovered, [], 2);
  for (const [index, file] of files.entries()) {
    expect(estimatedTestSeconds({ file, shards: 1 })).toBe(explicitWeights[index]);
    expect(plan.parallel.map((job) => job.file)).toContain(file);
  }
});
