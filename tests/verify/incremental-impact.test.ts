import { expect, test } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inherited, incrementalFixture, type IncrementalStage } from "./incremental-fixture";

const chain: IncrementalStage[] = [
  { id: "stageA", globs: ["a/**"], inputs: ["upstream.txt"] },
  { id: "stageB", globs: ["b/**"], dependsOn: ["stageA"] },
  { id: "stageC", globs: ["c/**"], dependsOn: ["stageB"], inputs: ["input.txt"] },
];
const ids = chain.map(({ id }) => id);
type F = ReturnType<typeof incrementalFixture>;
type R = ReturnType<F["initial"]>;

const cases: [string, (f: F, r: R) => void, string[]][] = [
  [
    "add",
    (f, r) => {
      f.makeCandidate(r, "a/added.txt", "added");
    },
    ids,
  ],
  [
    "delete",
    (f, r) => {
      f.git(r.dir, "rm", "a/one.txt");
      r.head = f.commit(r.dir, "delete tracked a");
    },
    ids,
  ],
  [
    "modify",
    (f, r) => {
      f.makeCandidate(r, "a/one.txt", "modified");
    },
    ids,
  ],
  [
    "rename out",
    (f, r) => {
      f.git(r.dir, "mv", "a/one.txt", "moved.txt");
      r.head = f.commit(r.dir, "rename out");
    },
    ids,
  ],
  [
    "rename in",
    (f, r) => {
      mkdirSync(join(r.dir, "a"), { recursive: true });
      f.git(r.dir, "mv", "outside.txt", "a/moved.txt");
      r.head = f.commit(r.dir, "rename in");
    },
    ids,
  ],
  [
    "own action input",
    (f, r) => {
      f.makeCandidate(r, "input.txt", "updated");
    },
    ["stageC"],
  ],
  [
    "upstream action input",
    (f, r) => {
      f.makeCandidate(r, "upstream.txt", "updated");
    },
    ids,
  ],
];

for (const [label, change, expected] of cases) {
  test("T06 re-executes the affected transitive closure for " + label, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(chain);
      f.makeCandidate(r, "c/one.txt", "candidate c");
      const first = f.run(r, ids).receipt;
      f.makeCandidate(r, "unrelated.txt", "unrelated");
      const unrelated = f.run(r, []).receipt;
      for (const id of ids) inherited(unrelated, id, first);
      change(f, r);
      const changed = f.run(r, expected).receipt;
      for (const id of ids.filter((id) => !expected.includes(id))) inherited(changed, id, first);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

for (const missing of ["stageA", "stageC"]) {
  test("T06 missing range of " + missing + " is a global dependency", () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(
        chain.map((stage) => (stage.id === missing ? { ...stage, globs: undefined } : stage)),
      );
      f.makeCandidate(r, "c/one.txt", "candidate c");
      const first = f.run(r, ids).receipt;
      f.makeCandidate(r, "outside.txt", "unrelated");
      const expected = missing === "stageA" ? ids : ["stageC"];
      const changed = f.run(r, expected).receipt;
      for (const id of ids.filter((id) => !expected.includes(id))) inherited(changed, id, first);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T06 prepare inputs invalidate dependent stage proof", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(chain, { prepare: ["prepare"], environment: "isolated" }, ["prepare.txt"]);
    f.makeCandidate(r, "c/one.txt", "candidate c");
    const first = f.run(r, ["prepare", ...ids]).receipt;
    f.makeCandidate(r, "outside.txt", "unrelated");
    const unrelated = f.run(r, ["prepare"]).receipt;
    for (const id of ids) inherited(unrelated, id, first);
    f.makeCandidate(r, "prepare.txt", "changed prepare input");
    f.run(r, ["prepare", ...ids]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const relevant of [false, true]) {
  test("T07 compares complete trees across non-ancestor history (relevant=" + relevant + ")", () => {
    const f = incrementalFixture();
    try {
      const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
      const first = f.run(r, ["stageA"]).receipt;
      f.git(r.dir, "reset", "--hard", r.base);
      f.write(r.dir, "a/one.txt", relevant ? "changed a" : "candidate a");
      f.write(r.dir, "b/one.txt", "candidate b");
      f.write(r.dir, "outside.txt", "alternate");
      r.head = f.commit(r.dir, "alternate history", ["a", "b", "outside.txt"]);
      const ancestry = f.s.run(["git", "-C", r.dir, "merge-base", "--is-ancestor", first.sha, r.head]);
      expect(ancestry.code).toBe(1);
      const next = f.run(r, relevant ? ["stageA"] : []).receipt;
      if (!relevant) inherited(next, "stageA", first);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T07 a vanished source object forces execution while task baseline remains readable", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"] }]);
    const first = f.run(r, ["stageA"]).receipt;
    f.git(r.dir, "reset", "--hard", r.base);
    f.makeCandidate(r, "a/one.txt", "candidate a");
    const gitDir = f.git(r.dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
    const object = join(gitDir, "objects", first.sha.slice(0, 2), first.sha.slice(2));
    renameSync(object, object + ".held");
    try {
      expect(f.s.run(["git", "-C", r.dir, "cat-file", "-e", first.sha]).code).not.toBe(0);
      f.run(r, ["stageA"]);
    } finally {
      renameSync(object + ".held", object);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

const configChanges: [string, (f: F) => void][] = [
  [
    "stage configuration",
    (f) => f.configure(chain.map((stage) => (stage.id === "stageC" ? { ...stage, globs: ["c/*"] } : stage))),
  ],
  [
    "upstream configuration",
    (f) => f.configure(chain.map((stage) => (stage.id === "stageA" ? { ...stage, globs: ["a/*"] } : stage))),
  ],
  [
    "action argv",
    (f) =>
      f.configure(
        chain.map((stage) =>
          stage.id === "stageC" ? { ...stage, argvExtra: 'console.log("changed command");' } : stage,
        ),
      ),
  ],
  [
    "stage options",
    (f) =>
      f.configure(
        chain.map((stage) => (stage.id === "stageC" ? { ...stage, options: ["--changed"] } : stage)),
      ),
  ],
  ["policy", (f) => f.configure(chain, { timeout_ms: 5000 })],
];
for (const [label, change] of configChanges) {
  test("T08 " + label + " invalidates affected stage proof", () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(chain);
      f.makeCandidate(r, "c/one.txt", "candidate c");
      const first = f.run(r, ids).receipt;
      f.makeCandidate(r, "outside.txt", "unrelated");
      change(f);
      const result = f.checkPass(f.verify(r, "--mode", "all"));
      const current = f.evidence().at(-1)!;
      expect(current.sha).toBe(r.head);
      expect(current.meta.policy_sha256).not.toBe(first.meta.policy_sha256);
      expect(current.meta.stages.find(({ stage }) => stage === "stageC")?.reused).not.toBe(true);
      expect(f.events().filter(({ head, id }) => head === r.head && id === "stageC")).toHaveLength(1);
      expect(result.ok).toBe(true);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T08 offline intent and fixture bytes independently invalidate proof", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "stageA", globs: ["a/**"], required_fixture_env: ["FORGE_FIXTURE_INPUT"] }]);
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "first");
    const args = ["--fixture-env", "FORGE_FIXTURE_INPUT=" + fixture];
    f.run(r, ["stageA"], ...args);
    f.makeCandidate(r, "outside.txt", "offline");
    f.run(r, ["stageA"], ...args, "--offline");
    f.makeCandidate(r, "outside.txt", "changed fixture");
    writeFileSync(fixture, "second");
    f.run(r, ["stageA"], ...args, "--offline");
    f.makeCandidate(r, "outside.txt", "unrelated");
    const source = f.evidence().at(-1)!;
    inherited(f.run(r, [], ...args, "--offline").receipt, "stageA", source);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T08 same HEAD changes to always, fixture requirement, glob and dependencies change policy", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(chain);
    f.makeCandidate(r, "c/one.txt", "candidate c");
    const fixture = join(f.s.root, "input-fixture");
    writeFileSync(fixture, "fixture");
    const flags = ["--fixture-env", "FORGE_FIXTURE_INPUT=" + fixture];
    const first = f.run(r, ids, ...flags).receipt;
    const restore = f.saveLedger();
    const mutations = [
      () =>
        f.edit(({ extensions }) => {
          extensions.stages.stageC.always = true;
        }),
      () =>
        f.edit(({ extensions }) => {
          extensions.stages.stageC.required_fixture_env = ["FORGE_FIXTURE_INPUT"];
        }),
      () =>
        f.edit(({ extensions }) => {
          extensions.actions.stageC.required_fixture_env = ["FORGE_FIXTURE_INPUT"];
        }),
      () =>
        f.edit(({ extensions }) => {
          extensions.stages.stageC.when_globs = ["c/*"];
        }),
      () =>
        f.edit(({ extensions }) => {
          extensions.stages.stageC.depends_on = ["stageA"];
        }),
    ];
    for (const mutate of mutations) {
      restore();
      f.configure(chain);
      mutate();
      const offset = f.events().length;
      const result = f.checkPass(f.verify(r, "--mode", "all", ...flags));
      expect(result.reused).not.toBe(true);
      expect(f.evidence().at(-1)?.meta.policy_sha256).not.toBe(first.meta.policy_sha256);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toContain("stageC");
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T08 prepare command and input declarations separately invalidate stage proofs", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(chain, { prepare: ["prepare"], environment: "isolated" }, ["prepare.txt"]);
    f.makeCandidate(r, "c/one.txt", "candidate c");
    const original = f.run(r, ["prepare", ...ids]).receipt;
    const restore = f.saveLedger();
    for (const field of ["argv", "inputs"]) {
      restore();
      f.configure(chain, { prepare: ["prepare"], environment: "isolated" }, ["prepare.txt"]);
      f.edit(({ extensions }) => {
        if (field === "argv") extensions.actions.prepare.argv[2] += '\nconsole.log("different prepare");';
        else extensions.actions.prepare.inputs = ["prepare.txt", "outside.txt"];
      });
      f.makeCandidate(r, "unrelated.txt", field);
      const fresh = f.run(r, ["prepare", ...ids]).receipt;
      expect(fresh.meta.policy_sha256).not.toBe(original.meta.policy_sha256);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);
