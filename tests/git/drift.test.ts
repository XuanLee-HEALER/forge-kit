import { afterEach, expect, test } from "bun:test";
import { renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { body, driftFixture, edit } from "./drift-fixture";

let f: ReturnType<typeof driftFixture> | undefined;
afterEach(() => {
  f?.s.cleanup();
  f = undefined;
});

test("T01 forward disjoint and same revision; T02 overlap with independent statistics", () => {
  f = driftFixture();
  const ours = f.commit({ "shared.txt": edit(1, "ours"), "ours.txt": "ours\n" });
  const target = f.commit({ "other.txt": "other\n" });
  const overlap = f.commit({ "shared.txt": edit(1, "target") });
  f.dirty();
  const benign = f.analyze(ours, target, "benign_drift", "--base", f.base);
  expect(benign).toMatchObject({
    ours_files: ["ours.txt", "shared.txt"],
    theirs_files: ["other.txt"],
    disjoint_theirs_files: ["other.txt"],
    affected_stages: [],
    unaffected_stages: [],
  });
  expect(f.analyze(ours, ours, "benign_drift", "--base", f.base).theirs_files).toEqual([]);
  const result = f.analyze(ours, overlap, "overlap_needs_scoping", "--base", f.base);
  expect(result).toMatchObject({
    overlap_files: ["shared.txt"],
    conflict_files: [],
    disjoint_theirs_files: ["other.txt"],
  });
  f.checkCounts(result, f.base, ours, ours, overlap);
  expect(result.scoping_context?.files).toEqual([
    { path: "shared.txt", ours: { added: 1, deleted: 1 }, theirs: { added: 1, deleted: 1 } },
  ]);
}, 30_000);

test("T03 forward merges distinguish automatic overlap and actual conflict resolution", () => {
  f = driftFixture();
  const ours = f.commit({ "shared.txt": edit(1, "ours") });
  f.git("switch", "-c", "side", f.base);
  const side = f.commit({ "shared.txt": edit(26, "side") });
  f.git("switch", "main");
  f.git("merge", "--no-ff", side, "-m", "merge");
  const merged = f.git("rev-parse", "HEAD");
  const clean = f.analyze(ours, merged, "overlap_needs_scoping", "--base", f.base);
  expect(clean.overlap_files).toEqual(["shared.txt"]);
  f.git("switch", "-c", "conflicting", f.base);
  const conflicting = f.commit({ "shared.txt": edit(1, "side conflict") });
  f.git("switch", "-c", "resolved", ours);
  expect(f.s.run(["git", "merge", "--no-ff", conflicting, "-m", "merge"], f.dir).code).toBe(1);
  const target = f.commit({ "shared.txt": edit(1, "resolved") });
  f.dirty();
  const conflict = f.analyze(ours, target, "conflict_reverify", "--base", f.base);
  expect(conflict).toMatchObject({
    ours_files: ["shared.txt"],
    theirs_files: ["shared.txt"],
    conflict_files: ["shared.txt"],
    overlap_files: [],
  });
  f.checkCounts(conflict, f.base, ours, ours, target);
}, 30_000);

test("T04 divergence and unrelated histories; T05 integrate uses distinct comparison bases", () => {
  f = driftFixture();
  const mb = f.commit({ "pre.txt": "pre\n" });
  const ours = f.commit({ "shared.txt": edit(1, "ours") });
  f.git("switch", "-c", "side", mb);
  const target = f.commit({ "shared.txt": edit(26, "theirs"), "separate.txt": "new\n" });
  expect(f.analyze(ours, target, "not_ancestor")).toMatchObject({
    affected_stages: [],
    unaffected_stages: [],
    ours_files: [],
    theirs_files: [],
  });
  for (const base of [undefined, f.base]) {
    const result = f.analyze(
      ours,
      target,
      "overlap_needs_scoping",
      ...f.integrate,
      ...(base ? ["--base", base] : []),
    );
    expect(result).toMatchObject({
      ours_files: base ? ["pre.txt", "shared.txt"] : ["shared.txt"],
      theirs_files: ["separate.txt", "shared.txt"],
      conflict_files: [],
      overlap_files: ["shared.txt"],
      disjoint_theirs_files: ["separate.txt"],
    });
    f.checkCounts(result, base ?? mb, ours, mb, target);
  }
  f.git("switch", "--orphan", "unrelated");
  const unrelated = f.commit({ "unrelated.txt": "new\n" });
  f.invalid("--ours", ours, "--target", unrelated, ...f.integrate);
}, 30_000);

test("T06 mixed conflict, overlap, disjoint and clean integrate; T10 exact special paths", () => {
  const conflictPath = "换行\n制表\t中文.txt";
  const shared = 'space "quoted".txt';
  f = driftFixture({
    [conflictPath]: body,
    [shared]: body,
    "-leading.txt": body,
    prefix: body,
    "prefix-more": body,
  });
  const ours = f.commit({
    [conflictPath]: edit(1, "ours conflict"),
    [shared]: edit(1, "ours"),
    "-leading.txt": edit(1, "ours"),
    prefix: edit(1, "ours"),
  });
  f.git("switch", "-c", "side", f.base);
  const target = f.commit({
    [conflictPath]: edit(1, "theirs conflict"),
    [shared]: edit(26, "theirs"),
    "prefix-more": edit(1, "theirs"),
    "distinct.txt": "new\n",
  });
  f.git("switch", "-c", "clean", f.base);
  const clean = f.commit({ "distinct.txt": "clean\n" });
  f.verifyGitMerge(ours, target, [conflictPath]);
  f.verifyGitMerge(ours, clean, []);
  f.dirty();
  const result = f.analyze(ours, target, "conflict_reverify", ...f.integrate);
  expect(result).toMatchObject({
    ours_files: ["-leading.txt", "prefix", shared, conflictPath].sort(),
    theirs_files: ["distinct.txt", "prefix-more", shared, conflictPath].sort(),
    conflict_files: [conflictPath],
    overlap_files: [shared],
    disjoint_theirs_files: ["distinct.txt", "prefix-more"],
  });
  f.checkCounts(result, f.base, ours, f.base, target);
  expect(f.analyze(ours, clean, "benign_drift", ...f.integrate).disjoint_theirs_files).toEqual([
    "distinct.txt",
  ]);
}, 30_000);

test("T07 rename/delete includes old and new paths with per-side counts", () => {
  f = driftFixture({ "old.txt": body });
  renameSync(join(f.dir, "old.txt"), join(f.dir, "new.txt"));
  const ours = f.commit();
  f.git("switch", "-c", "side", f.base);
  unlinkSync(join(f.dir, "old.txt"));
  const target = f.commit();
  f.verifyGitMerge(ours, target, ["new.txt"], ["old.txt"]);
  f.dirty();
  const result = f.analyze(ours, target, "conflict_reverify", ...f.integrate);
  expect(result).toMatchObject({
    conflict_files: ["new.txt", "old.txt"],
    overlap_files: [],
    disjoint_theirs_files: [],
  });
  f.checkCounts(result, f.base, ours, f.base, target);
  const n = body.split("\n").length - 1;
  expect(result.scoping_context?.files).toEqual([
    { path: "new.txt", ours: { added: n, deleted: 0 }, theirs: { added: 0, deleted: 0 } },
    { path: "old.txt", ours: { added: 0, deleted: n }, theirs: { added: 0, deleted: n } },
  ]);
}, 30_000);
