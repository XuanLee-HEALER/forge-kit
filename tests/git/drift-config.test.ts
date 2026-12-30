import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { driftStageImpact } from "../../src/verification-contracts/stage-inputs";
import { resolveVerificationForRepo, resolveVerificationInstance } from "../../src/workbench/instance";
import { developerGit } from "../helpers/git-tool";
import { driftFixture, edit } from "./drift-fixture";

let f: ReturnType<typeof driftFixture> | undefined;
afterEach(() => {
  f?.s.cleanup();
  f = undefined;
});

test("T08 selection of task attachment and explicit precedence, including integrate", () => {
  f = driftFixture(undefined, ["app", "other"]);
  const other = join(f.s.work, "other");
  mkdirSync(other);
  f.s.git(other, "init", "-b", "main");
  f.s.git(
    other,
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-m",
    "other",
  );
  const otherBase = f.s.git(other, "rev-parse", "HEAD").trim();
  const base = f.commit({ "pre.txt": "pre\n" });
  const mb = f.commit({ "middle.txt": "middle\n" });
  const ours = f.commit({ "ours.txt": "ours\n" });
  const target = f.commit({ "target.txt": "target\n" });
  f.git("switch", "-c", "side", mb);
  const side = f.commit({ "side.txt": "side\n" });
  const ledger = new Ledger(f.s.work);
  try {
    const open = (task: string, base_sha?: string) =>
      ledger.openTask({
        workflow_version: "0.4",
        task_id: task,
        title: task,
        endpoint: "local",
        depth: "targeted",
        repo: "app",
        branch: task,
        base_sha,
        head_sha: ours,
      });
    open("task", base);
    ledger.attachRepo({
      task_id: "task",
      repo: "other",
      branch: "main",
      base_sha: otherBase,
      head_sha: otherBase,
    });
    ledger.recordEvidence({
      task_id: "task",
      repo: "app",
      branch: "task",
      sha: ours,
      kind: "test",
      status: "pass",
      source: "hook",
      summary: "fixture evidence",
    });
    ledger.openTask({
      workflow_version: "0.4",
      task_id: "other-only",
      title: "other-only",
      endpoint: "local",
      depth: "targeted",
      repo: "other",
      branch: "other-only",
      base_sha: otherBase,
      head_sha: otherBase,
    });
    open("missing");
    open("invalid", base);
    ledger.db.run("UPDATE task_repos SET base_sha = NULL WHERE task_id = ?", ["missing"]);
    ledger.db.run("UPDATE task_repos SET base_sha = ? WHERE task_id = ?", ["f".repeat(40), "invalid"]);
  } finally {
    ledger.closeDb();
  }
  f.s.privateFile(".workbench/runs/task/active-fixture/marker", "active fixture\n");
  f.dirty();
  expect(f.analyze(ours, target, "benign_drift", "--task", "task", "--repo", "app").ours_files).toEqual([
    "middle.txt",
    "ours.txt",
  ]);
  expect(
    f.analyze(ours, target, "benign_drift", "--task", "task", "--base", f.base, "--repo", "app").ours_files,
  ).toEqual(["middle.txt", "ours.txt", "pre.txt"]);
  expect(f.analyze(ours, side, "benign_drift", "--task", "task", ...f.integrate)).toMatchObject({
    ours_files: ["middle.txt", "ours.txt"],
    theirs_files: ["side.txt"],
  });
  expect(f.analyze(ours, side, "benign_drift", ...f.integrate).ours_files).toEqual(["ours.txt"]);
  const args = ["--ours", ours, "--target", target];
  expect(f.invalid(...args)).toMatch(/--base|--task/);
  f.invalid(...args, "--task", "absent");
  f.invalid(...args, "--task", "missing");
  f.invalid(...args, "--task", "invalid");
  f.invalid(...args, "--task", "other-only");
  f.invalid(...args, "--repo", "absent", "--base", base);
}, 30_000);

test("T09 stage inputs, excludes, transitive dependencies, repo and profile selection", () => {
  f = driftFixture(undefined, ["app", "other"]);
  const matched = { "matched.txt": "ours\n", "input-only.txt": "ours\n", "excluded.txt": "ours\n" };
  const ours = f.commit(matched);
  const target = f.commit({
    "matched.txt": "target\n",
    "input-only.txt": "target\n",
    "excluded.txt": "target\n",
    "disjoint.txt": "new\n",
  });
  const configure = (p: string) => {
    const stages = {
      P: { action: "P", when_globs: [p] },
      I: { action: "I", when_globs: ["absent"] },
      D: { action: "D", when_globs: ["absent"], depends_on: ["P"] },
      E: { action: "E", when_globs: ["absent"], depends_on: ["D"] },
      Z: { action: "Z", when_globs: ["absent"] },
      X: { action: "X", when_globs: ["excluded.txt"], exclude_globs: ["excluded.txt"] },
      U: { action: "U", when_globs: ["disjoint.txt"] },
      Q: { action: "Q", when_globs: ["matched.txt"] },
    };
    f!.configure({
      stages,
      actions: Object.fromEntries(
        Object.keys(stages).map((id) => [
          id,
          { purpose: "verify", argv: ["true"], ...(id === "I" ? { inputs: ["input-only.txt"] } : {}) },
        ]),
      ),
      verification: {
        stages: ["P", "I", "D", "E", "Z", "X", "U"],
        profiles: { alternate: { stages: ["P", "D", "E", "U"] } },
        repos: { other: { stages: ["Q"] } },
      },
    });
  };
  const args = ["--base", f.base, "--repo", "app"];
  configure("matched.txt");
  const config = resolveVerificationInstance(f.s.work);
  const plan = resolveVerificationForRepo(config, "app");
  expect(
    driftStageImpact(f.s.work, "app", config, plan, ["matched.txt", "input-only.txt", "excluded.txt"]),
  ).toEqual({ affected_stages: ["P", "I", "D", "E"], unaffected_stages: ["Z", "X", "U"] });
  expect(f.analyze(ours, target, "overlap_needs_scoping", ...args)).toMatchObject({
    affected_stages: ["P", "I", "D", "E"],
    unaffected_stages: ["Z", "X", "U"],
  });
  expect(f.analyze(ours, target, "overlap_needs_scoping", ...args, "--profile", "alternate")).toMatchObject({
    affected_stages: ["P", "D", "E"],
    unaffected_stages: ["U"],
  });
  configure("absent");
  expect(f.analyze(ours, target, "overlap_needs_scoping", ...args)).toMatchObject({
    affected_stages: ["I"],
    unaffected_stages: ["P", "D", "E", "Z", "X", "U"],
  });
  expect(f.analyze(ours, ours, "benign_drift", ...args)).toMatchObject({
    affected_stages: [],
    unaffected_stages: ["P", "I", "D", "E", "Z", "X", "U"],
  });
  f.invalid("--ours", ours, "--target", target, ...args, "--profile", "absent");
}, 30_000);

test("T11 invalid options, revisions, configuration, Git failures and recovery", () => {
  f = driftFixture();
  const ours = f.commit({ "shared.txt": edit(1, "ours") });
  f.git("switch", "-c", "side", f.base);
  const target = f.commit({ "shared.txt": edit(26, "side") });
  const args = ["--ours", ours, "--target", target, ...f.integrate];
  expect(f.analyze("main", "side", "overlap_needs_scoping", ...f.integrate)).toEqual(
    f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate),
  );
  const blob = f.git("rev-parse", `${ours}:shared.txt`);
  for (const bad of [
    [],
    ["--ours", ours],
    ["--target", target],
    ["--ours"],
    [...args, "--unknown"],
    [...args, "--mode", "bad"],
    [...args, "--base", "missing"],
    [...args, "--base=--help"],
    ["--ours=--help", "--target", target],
    ["--ours", ours, "--target=--help"],
    ["--ours", blob, "--target", target],
    ["--ours", "invalid", "--target", target],
  ])
    f.invalid(...bad);
  f.s.privateFile(".workbench/workbench.yaml", "extensions: [\n");
  f.invalid(...args);
  f.configure();
  const wrapper = join(f.s.bin, "git");
  const actual = developerGit || "/usr/bin/git";
  for (const command of ["merge-base", "merge-tree"]) {
    writeFileSync(
      wrapper,
      `#!/bin/sh\nfor arg in "$@"; do\n if [ "$arg" = ${command} ]; then echo SYNTHETIC_BODY_DO_NOT_PRINT >&2; exit 73; fi\ndone\nexec '${actual.replaceAll("'", "'\\''")}' "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    f.invalid(...args);
  }
  writeFileSync(wrapper, `#!/bin/sh\nexec '${actual.replaceAll("'", "'\\''")}' "$@"\n`);
  expect(f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate).overlap_files).toEqual([
    "shared.txt",
  ]);
}, 30_000);

for (const union of [false, true]) {
  test(`T14 committed attributes independent of dirty checkout: ${union ? "merge=union" : "-diff"}`, () => {
    f = driftFixture();
    const ours = f.commit({
      "shared.txt": edit(1, "ours"),
      ".gitattributes": `shared.txt ${union ? "merge=union" : "-diff"}\n`,
    });
    f.git("switch", "-c", "side", f.base);
    const target = f.commit({ "shared.txt": edit(union ? 1 : 26, "target") });
    const control = f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate);
    f.write({ ".gitattributes": `shared.txt ${union ? "merge=text" : "diff"}\n` });
    expect(f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate)).toEqual(control);
    f.git("clean", "-f", "--", ".gitattributes");
    if (!union)
      expect(control.scoping_context?.files).toEqual([
        { path: "shared.txt", ours: { added: null, deleted: null }, theirs: { added: 1, deleted: 1 } },
      ]);
    f.git("switch", "main");
    expect(f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate)).toEqual(control);
    f.write({ ".gitattributes": `shared.txt ${union ? "merge=text" : "diff"}\n` });
    expect(f.analyze(ours, target, "overlap_needs_scoping", ...f.integrate)).toEqual(control);
    if (union) {
      const ordinary = f.commit();
      expect(f.analyze(ordinary, target, "conflict_reverify", ...f.integrate).conflict_files).toEqual([
        "shared.txt",
      ]);
    }
  }, 30_000);
}

test("T13 public git help registers drift without analysis or writes", () => {
  f = driftFixture();
  const help = f.run("--help");
  expect(help.code).toBe(0);
  expect(help.out).toContain("--ours");
  for (const option of [
    "--target",
    "--base",
    "--repo",
    "--task",
    "--mode",
    "--profile",
    "--strict",
    "--json",
  ])
    expect(help.out).toContain(option);
}, 30_000);
