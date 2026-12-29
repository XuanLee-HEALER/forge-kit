import { expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { incrementalFixture, inherited } from "./incremental-fixture";

const profile = ["--profile", "acceptance"];
const stages = [
  { id: "first", globs: ["a/**"] },
  { id: "second", globs: ["b/**"] },
];

test("T04 name inheritance, complete repo replacement, profile overrides and default execution", () => {
  const f = incrementalFixture(["app", "other"]);
  try {
    f.configure(stages, {
      stages: ["first"],
      profiles: {
        acceptance: { stages: ["first"], prepare: ["prepare"], environment: "isolated", timeout_ms: 3_000 },
        shared: { stages: ["second"] },
      },
      repos: {
        app: {
          prepare: [],
          environment: "worktree",
          profiles: { acceptance: { stages: ["second"] }, extra: { stages: ["first"] } },
        },
      },
    });
    const a = f.changedRepo();
    const b = f.repo("other");
    for (const r of [a, b]) {
      f.makeCandidate(r, "a/one.txt", "candidate");
      f.makeCandidate(r, "b/one.txt", "candidate");
    }
    f.open([a, b]);
    const run = (r: typeof a, name: string | undefined, ids: string[], isolated = false) => {
      const offset = f.events().length;
      f.checkPass(f.verify(r, "--mode", "all", ...(name ? ["--profile", name] : [])));
      const events = f.events().slice(offset);
      expect(events.map(({ id }) => id)).toEqual(ids);
      for (const event of events) {
        expect(event.checkout === r.dir).toBe(!isolated);
      }
      expect(f.evidence().at(-1)?.meta.verification_profile).toBe(name);
    };
    run(a, undefined, ["first"]);
    run(a, "acceptance", ["second"]);
    run(a, "shared", ["second"]);
    run(a, "extra", ["first"]);
    run(b, "acceptance", ["prepare", "first"], true);
    run(b, "shared", ["second"]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T05 invalid named configurations and CLI names cannot start the default plan", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    const invalid = [
      { profiles: { "bad name": { stages: ["first"] } } },
      { profiles: { acceptance: { stages: ["absent"] } } },
      { profiles: { acceptance: { stages: ["second", "first"], environment: "wrong" } } },
      { profiles: { acceptance: { stages: ["first"], timeout_ms: 0 } } },
      { profiles: { acceptance: { stages: ["first"], prepare_timeout_ms: -1 } } },
      { profiles: { acceptance: { stages: ["first"], prepare: ["absent"] } } },
      { profiles: { acceptance: { stages: ["first"], fail_fast: "false" } } },
      { required_profiles: "acceptance" },
      { required_profiles: ["absent"] },
    ];
    for (const verification of invalid) {
      f.configure(stages, verification);
      const result = f.verify(r, "--mode", "all", ...profile);
      expect(result.code, JSON.stringify(verification)).not.toBe(0);
      expect(result.err + result.out).toMatch(/profiles|acceptance/);
      expect(f.events()).toEqual([]);
    }
    f.configure([{ id: "first" }, { id: "second", dependsOn: ["first"] }], {
      profiles: { acceptance: { stages: ["second", "first"] } },
    });
    expect(f.verify(r, "--mode", "all", ...profile).code).not.toBe(0);
    f.configure(stages, { profiles: { acceptance: { stages: ["first"] } } });
    for (const name of ["missing", "bad name"]) {
      const result = f.verify(r, "--mode", "all", "--profile", name);
      expect(result.code).not.toBe(0);
      expect(result.err + result.out).toMatch(/profile/i);
      expect(f.events()).toEqual([]);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const directAcrossCommit of [false, true]) {
  test("T06 named partial failure retains independent real pass: across commit=" + directAcrossCommit, () => {
    const f = incrementalFixture();
    try {
      const r = f.initial(
        [
          { ...stages[0], inputs: ["input.txt"] },
          { ...stages[1], dependsOn: ["first"] },
        ],
        { profiles: { acceptance: { stages: ["first", "second"], fail_fast: false } } },
      );
      f.edit(({ extensions }) => {
        extensions.stages.first.exclude_globs = ["a/excluded/**"];
        extensions.stages.second.flaky_retries = 1;
      });
      writeFileSync(f.control, JSON.stringify({ id: "second", exit: 19 }));
      expect(f.verify(r, "--mode", "all", ...profile).code).not.toBe(0);
      expect(f.events().map(({ id }) => id)).toEqual(["first", "second", "second"]);
      const failed = f.evidence().at(-1)!;
      expect(failed.status).toBe("fail");
      expect(failed.meta.verification_profile).toBe("acceptance");
      expect(failed.meta.stages[0]).toMatchObject({
        incremental_policy_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        incremental_execution_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      rmSync(f.control);
      if (directAcrossCommit) f.makeCandidate(r, "a/excluded/one.txt", "unrelated");
      const recovered = f.run(r, ["second"], ...profile).receipt;
      inherited(recovered, "first", failed);
      f.makeCandidate(r, "outside.txt", "unrelated");
      const reused = f.run(r, [], ...profile).receipt;
      inherited(reused, "first", failed);
      f.makeCandidate(r, "input.txt", "actual causal input");
      f.run(r, ["first", "second"], ...profile);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("T07 named proof invalidation by strategy, action input, fixture and absent evidence", () => {
  const f = incrementalFixture();
  try {
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "initial");
    const flags = [...profile, "--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    const r = f.initial(
      [{ id: "first", globs: ["a/**"], inputs: ["input.txt"], required_fixture_env: ["FORGE_FIXTURE_TEST"] }],
      { profiles: { acceptance: { stages: ["first"] } } },
    );
    f.run(r, ["first"], ...flags);
    f.makeCandidate(r, "outside.txt", "unrelated");
    f.run(r, [], ...flags);
    f.edit(({ extensions }) => {
      extensions.stages.first.exclude_globs = ["a/ignored/**"];
    });
    f.run(r, ["first"], ...flags);
    f.makeCandidate(r, "input.txt", "input changed");
    f.run(r, ["first"], ...flags);
    writeFileSync(fixture, "fixture changed");
    f.run(r, ["first"], ...flags);
    const restore = f.saveLedger();
    const claim = structuredClone(f.evidence().at(-1)!);
    delete (claim.meta.stages[0] as Record<string, unknown>).incremental_execution_sha256;
    f.appendReceipt(r, claim);
    f.makeCandidate(r, "outside.txt", "after incomplete proof");
    f.run(r, ["first"], ...flags);
    restore();
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T04 selected profile controls fail-fast and stage and prepare timeouts", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "first" }, { id: "second" }], {
      fail_fast: true,
      timeout_ms: 20_000,
      prepare_timeout_ms: 20_000,
      profiles: {
        acceptance: {
          stages: ["first", "second"],
          fail_fast: false,
          timeout_ms: 200,
          prepare_timeout_ms: 200,
          environment: "isolated",
          prepare: ["prepare"],
        },
      },
    });
    writeFileSync(f.control, JSON.stringify({ id: "first", exit: 19 }));
    expect(f.verify(r, "--mode", "all", ...profile).code).not.toBe(0);
    expect(f.events().map(({ id }) => id)).toEqual(["prepare", "first", "second"]);
    let before = f.events().length;
    writeFileSync(f.control, JSON.stringify({ id: "first", sleep: true }));
    const stageStart = performance.now();
    expect(f.verify(r, "--mode", "all", ...profile).code).not.toBe(0);
    expect(performance.now() - stageStart).toBeLessThan(8000);
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toContain("first");
    before = f.events().length;
    writeFileSync(f.control, JSON.stringify({ id: "prepare", sleep: true }));
    const prepareStart = performance.now();
    expect(f.verify(r, "--mode", "all", ...profile).code).not.toBe(0);
    expect(performance.now() - prepareStart).toBeLessThan(8000);
    expect(
      f
        .events()
        .slice(before)
        .map(({ id }) => id),
    ).toEqual(["prepare"]);
    rmSync(f.control);
    f.run(r, ["prepare", "first", "second"], ...profile);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
