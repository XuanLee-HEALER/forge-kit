import { expect, test } from "bun:test";
import { incrementalFixture, inherited } from "./incremental-fixture";
import { selectionTask } from "./change-selection-fixture";

const stage = "check";
const plan = ["--profile", "acceptance"];
const configure = (f: ReturnType<typeof incrementalFixture>) =>
  f.edit(({ extensions }) => {
    extensions.stages.check.exclude_globs = ["a/excluded/**", "input.txt"];
  });

test("T01 exclusion configuration validates repository globs and verify purpose", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: stage }]);
    configure(f);
    expect(f.call("instance", "show", "verification", "default", "--json").code).toBe(0);
    for (const value of [[], "a/**", [7], ["/a/**"], ["../a"], ["a/[x]"], ["!a/**"]]) {
      f.edit(({ extensions }) => {
        extensions.stages.check.exclude_globs = value;
      });
      const result = f.verify(r, "--mode", "all");
      expect(result.code, JSON.stringify(value)).not.toBe(0);
      expect(result.out + result.err).toContain("exclude_globs");
      expect(f.events()).toEqual([]);
    }
    for (const purpose of ["observe", "delivery"] as const) {
      f.configure([{ id: stage }], { stages: [] });
      f.edit(({ extensions }) => {
        Object.assign(extensions.actions.check, { purpose });
        extensions.stages.check.exclude_globs = ["a/**"];
      });
      const result = f.call("instance", "show", "verification", "default", "--json");
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain("exclude_globs");
    }
    f.configure([{ id: stage }]);
    f.run(r, [stage]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const paths of [
  ["a/excluded/a.txt"],
  ["outside.txt"],
  ["a/one.txt"],
  ["a/excluded/a.txt", "a/one.txt"],
]) {
  test("T02 initial selection and cross-commit influence: " + paths.join(", "), () => {
    const f = incrementalFixture();
    try {
      f.configure([{ id: stage, globs: ["a/**"] }, { id: "unconditional" }]);
      configure(f);
      f.edit(({ extensions }) => {
        extensions.stages.unconditional.exclude_globs = ["a/excluded/**"];
      });
      const r = f.repo("app", {
        "a/one.txt": "base",
        "a/rename.txt": "tracked rename endpoint",
        "outside.txt": "base",
      });
      for (const path of paths) f.write(r.dir, path, "initial");
      r.head = f.commit(r.dir, "initial", paths);
      f.open([r]);
      const first = f.run(r, [
        ...(paths.includes("a/one.txt") ? [stage] : []),
        ...(paths.some((path) => !path.startsWith("a/excluded/")) ? ["unconditional"] : []),
      ]).receipt;
      expect(first.meta.selected_stages.includes(stage)).toBe(paths.includes("a/one.txt"));
      f.makeCandidate(r, "a/other.txt", "now relevant");
      const relevant = f.run(r, [stage, "unconditional"]).receipt;
      for (const path of paths) f.write(r.dir, path, "second");
      r.head = f.commit(r.dir, "second", paths);
      const after = f.run(r, [
        ...(paths.includes("a/one.txt") ? [stage] : []),
        ...(paths.some((path) => !path.startsWith("a/excluded/")) ? ["unconditional"] : []),
      ]).receipt;
      if (!paths.includes("a/one.txt")) inherited(after, stage, relevant);
      if (paths.every((path) => path.startsWith("a/excluded/"))) inherited(after, "unconditional", relevant);
      f.git(r.dir, "mv", "a/rename.txt", "renamed.txt");
      r.head = f.commit(r.dir, "rename out");
      f.run(r, [stage, "unconditional"]);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T03 explicit action inputs and preparation invalidate filtered stages and dependents", () => {
  const f = incrementalFixture();
  try {
    f.configure(
      [
        { id: stage, globs: ["a/**"], inputs: ["input.txt"] },
        { id: "dependent", globs: ["b/**"], dependsOn: [stage] },
        { id: "always", always: true },
      ],
      {
        profiles: {
          acceptance: {
            stages: [stage, "dependent", "always"],
            prepare: ["prepare"],
            environment: "isolated",
          },
        },
      },
      ["prepare.txt"],
    );
    configure(f);
    const r = f.repo("app", { "input.txt": "base", "prepare.txt": "base" });
    f.makeCandidate(r, "input.txt", "initial explicitly declared input");
    f.open([r]);
    const first = f.run(r, ["prepare", stage, "dependent", "always"], ...plan).receipt;
    for (const path of ["input.txt", "prepare.txt"]) {
      f.makeCandidate(r, path, "changed");
      f.run(r, ["prepare", stage, "dependent", "always"], ...plan);
    }
    f.edit(({ extensions }) => {
      extensions.stages.check.exclude_globs = ["a/excluded/**", "input.txt", "other/**"];
    });
    const fresh = f.run(r, ["prepare", stage, "dependent", "always"], ...plan).receipt;
    expect(fresh.meta.policy_sha256).not.toBe(first.meta.policy_sha256);
    expect(fresh.meta.stages[0]).toHaveProperty("incremental_policy_sha256");
    expect(fresh.meta.stages[0]).not.toMatchObject({
      incremental_policy_sha256: (first.meta.stages[0] as Record<string, unknown>).incremental_policy_sha256,
    });
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T03 explicit phase request retains excluded stage dependency closure", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([
      { id: "check", globs: ["a/**"] },
      { id: "dependent", globs: ["b/**"], dependsOn: ["check"] },
      { id: "always", always: true },
    ]);
    f.edit(({ extensions }) => {
      extensions.stages.check.exclude_globs = ["a/**"];
      extensions.stages.dependent.exclude_globs = ["b/**"];
    });
    f.run(r, ["always"]);
    f.ledger("phase", "start", selectionTask, "--id", "p1", "--title", "Explicit stage fixture", "--json");
    const before = f.events().length;
    f.checkPass(f.verify(r, "--stage", "dependent"));
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toEqual(["check", "dependent"]);
    expect(f.evidence().at(-1)?.meta).toMatchObject({
      verification_scope: "phase",
      selected_stages: ["check", "dependent"],
    });
  } finally {
    f.s.cleanup();
  }
}, 30_000);
