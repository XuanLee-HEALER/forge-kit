import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { prepareFixture, type PrepareFixture, verifyPass } from "./prepare-fixture";

/** Each launcher records its identity through the probe before returning its result. */
function launcher(directory: string, version: string) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, "prepare-path-tool"),
    "#!/bin/sh\nexport PREPARE_TOOL=" + JSON.stringify(version) + '\nexec "$@"\n',
    { mode: 0o755 },
  );
}

/** Read the public JSON while allowing unrelated readiness gate failures. */
function hints(f: PrepareFixture): unknown[] {
  const result = f.call("ledger", "readiness", f.id, "--repo", "service", "--json");
  const report = JSON.parse(result.out);
  expect(report.bindings).toHaveLength(1);
  return report.verification_hints;
}

test("isolated preparation binds the PATH fallback executable used by the clean checkout", () => {
  const f = prepareFixture({ ".gitignore": "node_modules/\n.venv/\n" });
  try {
    launcher(join(f.dir, ".venv/bin"), "worktree-shadow");
    launcher(f.s.bin, "fallback-v1");
    f.s.env.PATH = [".venv/bin", f.s.env.PATH].join(delimiter);
    expect(f.git(f.dir, "check-ignore", ".venv/bin/prepare-path-tool")).toBe(".venv/bin/prepare-path-tool");
    const prepare = f.probe("prepare", "", "env.PREPARE_TOOL");
    prepare.argv.unshift("prepare-path-tool");
    const check = f.probe("check", "", "null", "verify");
    f.configure({ prepare, check }, { environment: "isolated", prepare: ["prepare"] });
    const { head, freeze } = f.open();

    verifyPass(f.verify());
    const first = f.receipts();
    expect(first).toHaveLength(1);
    const firstSteps = f.steps();
    expect(firstSteps.map(({ id, value }) => [id, value])).toEqual([
      ["prepare", "fallback-v1"],
      ["check", null],
    ]);
    expect(hints(f)).toEqual([]);
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    expect(f.steps()).toEqual(firstSteps);
    expect(f.receipts()).toEqual(first);

    launcher(f.s.bin, "fallback-v2");
    expect(hints(f)).toEqual([]);
    expect(f.steps()).toEqual(firstSteps);
    expect(f.receipts()).toEqual(first);
    expect(verifyPass(f.verify()).reused).not.toBe(true);
    const updatedSteps = f.steps();
    expect(updatedSteps.slice(firstSteps.length).map(({ id, value }) => [id, value])).toEqual([
      ["prepare", "fallback-v2"],
      ["check", null],
    ]);
    expect(updatedSteps.every((step) => step.head === head)).toBe(true);
    const updated = f.receipts();
    expect(updated).toHaveLength(2);
    expect(updated[0]).toEqual(first[0]);
    expect(updated[1]).toMatchObject({
      status: "pass",
      sha: head,
      meta: { environment: "isolated", freeze_seq: freeze },
    });
    expect(updated[1].meta.policy_sha256).toBe(first[0].meta.policy_sha256);
    expect(updated[1].meta.reuse_key).not.toBe(first[0].meta.reuse_key);
    expect(hints(f)).toEqual([]);
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    expect(f.steps()).toEqual(updatedSteps);
    expect(f.receipts()).toEqual(updated);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test.each([
  ["with an external fallback", true],
  ["without an external fallback", false],
] as const)(
  "isolated preparation uses a tracked executable from a relative PATH entry %s",
  (_, hasFallback) => {
    const f = prepareFixture();
    try {
      launcher(join(f.dir, "tools/bin"), "tracked-tool");
      if (hasFallback) launcher(f.s.bin, "fallback-tool");
      const candidate = f.commit(f.dir, "track executable", "tools/bin/prepare-path-tool");
      f.s.env.PATH = ["tools/bin", f.s.env.PATH].join(delimiter);
      const prepare = f.probe("prepare", "", "env.PREPARE_TOOL");
      prepare.argv.unshift("prepare-path-tool");
      const check = f.probe("check", "", "null", "verify");
      f.configure({ prepare, check }, { environment: "isolated", prepare: ["prepare"] });
      f.open();

      verifyPass(f.verify());
      const steps = f.steps();
      expect(steps.map(({ id, value, head }) => [id, value, head])).toEqual([
        ["prepare", "tracked-tool", candidate],
        ["check", null, candidate],
      ]);
      expect(steps[0].checkout).not.toBe(f.dir);
      expect(hints(f)).toEqual([]);
      expect(verifyPass(f.verify())).toMatchObject({ reused: true, head: candidate });
      expect(f.steps()).toEqual(steps);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  },
  20_000,
);

test("T06 relative PATH order selects distinct pinned tools at the action cwd on one SHA", () => {
  const f = prepareFixture({ "app/marker": "action cwd" });
  try {
    launcher(join(f.dir, "app/first"), "first");
    launcher(join(f.dir, "app/second"), "second");
    const paths = ["app/first/prepare-path-tool", "app/second/prepare-path-tool"];
    const head = f.commit(f.dir, "track both selectable tools", ...paths);
    const prepare = f.probe("prepare", "", "env.PREPARE_TOOL");
    prepare.cwd = "service/app";
    prepare.argv.unshift("prepare-path-tool");
    f.configure(
      { prepare, check: f.probe("check", "", "null", "verify") },
      {
        environment: "isolated",
        prepare: ["prepare"],
      },
    );
    f.open();
    const operatorPath = f.s.env.PATH;
    f.s.env.PATH = ["first", "second", operatorPath].join(delimiter);
    verifyPass(f.verify());
    f.s.env.PATH = ["second", "first", operatorPath].join(delimiter);
    expect(verifyPass(f.verify()).reused).not.toBe(true);
    const [original, changed] = f.receipts();
    expect(changed.meta.policy_sha256).toBe(original.meta.policy_sha256);
    expect(changed.meta.reuse_key).not.toBe(original.meta.reuse_key);
    const steps = f.steps().filter(({ id }) => id === "prepare");
    expect(steps.map(({ value }) => value)).toEqual(["first", "second"]);
    for (const step of steps) {
      expect(step).toMatchObject({ head, cwd: join(step.checkout, "app") });
      expect(step.checkout).not.toBe(f.dir);
    }
    expect(hints(f)).toEqual([]);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);
