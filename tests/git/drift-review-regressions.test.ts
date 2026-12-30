import { afterEach, expect, test } from "bun:test";
import { selectAffectedTests } from "../../scripts/test-affected";
import { planTestJobs } from "../../scripts/test-suite-plan";
import { estimatedTestSeconds } from "../../scripts/test-suite-weights";
import { kit } from "../helpers/sandbox";
import { body, driftFixture, edit } from "./drift-fixture";

let f: ReturnType<typeof driftFixture> | undefined;
afterEach(() => {
  f?.s.cleanup();
  f = undefined;
});

test("Q-02 mixed integrate conflict and overlap affect both stage scopes, excluding disjoint paths", () => {
  f = driftFixture({ "conflict.txt": body, "overlap.txt": body });
  const ours = f.commit({ "conflict.txt": edit(1, "ours"), "overlap.txt": edit(1, "ours") });
  f.git("switch", "-c", "side", f.base);
  const target = f.commit({
    "conflict.txt": edit(1, "target"),
    "overlap.txt": edit(26, "target"),
    "disjoint.txt": "target\n",
  });
  f.verifyGitMerge(ours, target, ["conflict.txt"]);
  f.configure({
    actions: Object.fromEntries(
      ["conflict", "overlap", "disjoint", "dependent", "unrelated"].map((id) => [
        id,
        { purpose: "verify", argv: ["true"] },
      ]),
    ),
    stages: {
      conflict: { action: "conflict", when_globs: ["conflict.txt"] },
      overlap: { action: "overlap", when_globs: ["overlap.txt"] },
      disjoint: { action: "disjoint", when_globs: ["disjoint.txt"] },
      dependent: { action: "dependent", when_globs: ["absent.txt"], depends_on: ["conflict"] },
      unrelated: { action: "unrelated", when_globs: ["absent.txt"] },
    },
    verification: { stages: ["conflict", "overlap", "disjoint", "dependent", "unrelated"] },
  });
  f.dirty();
  const result = f.analyze(ours, target, "conflict_reverify", ...f.integrate);
  expect(result).toMatchObject({
    conflict_files: ["conflict.txt"],
    overlap_files: ["overlap.txt"],
    disjoint_theirs_files: ["disjoint.txt"],
    affected_stages: ["conflict", "overlap", "dependent"],
    unaffected_stages: ["disjoint", "unrelated"],
  });
  f.checkCounts(result, f.base, ours, f.base, target);
}, 30_000);

test("B-01/Q-01 configured merge drivers do not block same-commit or linear forward analysis", () => {
  f = driftFixture();
  const ours = f.commit({ "shared.txt": edit(1, "ours"), ".gitattributes": "shared.txt merge=fixture\n" });
  const target = f.commit({ "disjoint.txt": "target\n" });
  const overlap = f.commit({ "shared.txt": edit(1, "target") });
  f.git("switch", "-c", "side", ours);
  const side = f.commit({ "shared.txt": edit(1, "side") });
  f.git("config", "merge.fixture.driver", "false");
  f.dirty();
  expect(f.analyze(ours, ours, "benign_drift", "--base", f.base)).toMatchObject({
    ours_files: [".gitattributes", "shared.txt"],
    theirs_files: [],
  });
  expect(f.analyze(ours, target, "benign_drift", "--base", f.base)).toMatchObject({
    theirs_files: ["disjoint.txt"],
    disjoint_theirs_files: ["disjoint.txt"],
  });
  expect(f.analyze(ours, overlap, "overlap_needs_scoping", "--base", f.base)).toMatchObject({
    overlap_files: ["shared.txt"],
    conflict_files: [],
  });
  f.invalid("--ours", overlap, "--target", side, ...f.integrate);
}, 30_000);

test("B-02 non-ancestor analysis still rejects an invalid explicit baseline", () => {
  f = driftFixture();
  const ours = f.commit({ "shared.txt": edit(1, "ours") });
  f.git("switch", "-c", "side", f.base);
  const target = f.commit({ "distinct.txt": "target\n" });
  const blob = f.git("rev-parse", `${ours}:shared.txt`);
  f.dirty();
  const expected = f.analyze(ours, target, "not_ancestor");
  expect(f.analyze(ours, target, "not_ancestor", "--base", f.base)).toEqual(expected);
  expect(f.analyze(ours, target, "not_ancestor", "--task", "absent")).toEqual(expected);
  for (const base of ["definitely-missing-ref", blob]) {
    f.invalid("--ours", ours, "--target", target, "--base", base);
    f.invalid("--ours", ours, "--target", target, "--base", base, "--strict");
  }
}, 30_000);

test("review regressions are selected by drift changes and have explicit scheduling weight", () => {
  const file = "tests/git/drift-review-regressions.test.ts";
  for (const path of [
    "src/git/drift.ts",
    "src/workbench-ops/wb-git-drift.ts",
    "src/verification-contracts/stage-inputs.ts",
  ]) {
    const result = selectAffectedTests(kit, { paths: [path] });
    if (!("files" in result)) throw new Error("Expected scoped selection");
    expect(result.files).toContain(file);
  }
  const discovered = new Bun.Glob(
    "tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}",
  ).scanSync(kit);
  expect(planTestJobs(discovered, [], 2).parallel.map((job) => job.file)).toContain(file);
  expect(estimatedTestSeconds({ file, shards: 1 })).toBe(8);
});
