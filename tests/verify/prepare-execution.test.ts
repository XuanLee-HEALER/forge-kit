import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addFixedGitlink, prepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

const readArtifact = 'existsSync(artifact) ? readFileSync(artifact, "utf8") : null';
const writeArtifact =
  'mkdirSync(join(checkout, "node_modules"), {recursive: true}); writeFileSync(artifact, "prepared");';

test("worktree uses local dependencies and both isolation entry points execute declared preparation", () => {
  const f = prepareFixture();
  try {
    const { head } = f.open();
    const dependency = join(f.dir, "node_modules/value.txt");
    f.file(f.dir, "node_modules/value.txt", "operator dependency");
    const actions = {
      warm: f.probe("warm", writeArtifact),
      check: f.probe("check", "", readArtifact, "verify"),
    };
    f.configure(actions, { environment: "worktree", prepare: ["warm"] });
    verifyPass(f.verify());
    expect(f.steps()).toEqual([
      expect.objectContaining({
        id: "check",
        cwd: f.dir,
        environment: "worktree",
        head,
        value: "operator dependency",
      }),
    ]);
    f.file(f.dir, "tracked.txt", "dirty");
    verifyFail(f.verify(), /uncommitted changes/i);
    expect(f.steps()).toHaveLength(1);
    f.file(f.dir, "tracked.txt", "candidate\n");

    verifyPass(f.verify("--isolated"));
    f.configure(actions, { environment: "isolated", prepare: ["warm"] });
    verifyPass(f.verify());
    expect(f.steps().map(({ id, value }) => [id, value])).toEqual([
      ["check", "operator dependency"],
      ["warm", null],
      ["check", "prepared"],
      ["warm", null],
      ["check", "prepared"],
    ]);
    for (const step of f.steps().slice(1)) {
      expect(step).toMatchObject({ cwd: step.checkout, environment: "isolated", head });
      expect(step.checkout).not.toBe(f.dir);
      expect(existsSync(step.checkout)).toBe(false);
    }
    expect(readFileSync(dependency, "utf8")).toBe("operator dependency");
    expect(f.git(f.dir, "status", "--porcelain")).toBe("");
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const lock of ["none", "bun.lock", "bun.lockb", "pnpm-lock.yaml", "package-lock.json", "yarn.lock"]) {
  test("isolated empty preparation runs the stage without invoking a package manager with " + lock, () => {
    const f = prepareFixture();
    try {
      const check = f.probe("check", "", readArtifact, "verify");
      if (lock !== "none") {
        f.file(f.dir, lock, "fixture lock for " + lock);
        f.commit(f.dir, "add project lock", lock);
      }
      if (lock === "bun.lock" || lock === "bun.lockb") {
        // A valid but stale text lock exercises absolute-path Bun installation as well as PATH probes.
        if (lock === "bun.lock") {
          f.file(
            f.dir,
            lock,
            JSON.stringify({ lockfileVersion: 1, workspaces: { "": { name: "fixture" } }, packages: {} }),
          );
        }
        f.file(
          f.dir,
          "package.json",
          JSON.stringify({ name: "fixture", dependencies: { local: "file:./local-dep" } }),
        );
        f.file(f.dir, "local-dep/package.json", JSON.stringify({ name: "local", version: "1.0.0" }));
        f.commit(
          f.dir,
          "declare mismatched local dependency",
          lock,
          "package.json",
          "local-dep/package.json",
        );
        const frozen = f.s.run(
          [process.execPath, "install", "--offline", "--frozen-lockfile", "--ignore-scripts"],
          f.dir,
        );
        expect(frozen.code, frozen.out + frozen.err).not.toBe(0);
        expect(frozen.err + frozen.out).toMatch(/lockfile|parsing/i);
        expect(f.git(f.dir, "status", "--porcelain")).toBe("");
      }
      const { head } = f.open();
      const invoked = join(f.s.root, "package-manager-invoked");
      unlinkSync(join(f.s.bin, "bun"));
      for (const executable of ["bun", "npm", "pnpm", "yarn"]) {
        writeFileSync(
          join(f.s.bin, executable),
          `#!/bin/sh\nprintf '%s\\n' "$0" >> ${JSON.stringify(invoked)}\nexit 97\n`,
          { mode: 0o755 },
        );
      }
      f.configure({ check }, { environment: "isolated", prepare: [] });
      verifyPass(f.verify());
      expect(f.steps()).toEqual([
        expect.objectContaining({ id: "check", environment: "isolated", head, value: null }),
      ]);
      expect(f.receipts()).toHaveLength(1);
      expect(f.receipts()[0]).toMatchObject({
        sha: head,
        status: "pass",
        meta: { stages: [{ stage: "check", exit_code: 0 }] },
      });
      expect(existsSync(invoked)).toBe(false);

      if (lock === "bun.lock") {
        // Even though the original worktree can satisfy the check, isolation never falls back to it.
        f.file(f.dir, "node_modules/value.txt", "installed only in original worktree");
        f.configure(
          {
            check: f.probe(
              "check",
              'if (!existsSync(artifact)) { console.error("fixture dependency is missing"); process.exit(19); }',
              readArtifact,
              "verify",
            ),
          },
          { environment: "isolated", prepare: [] },
        );
        verifyFail(f.verify(), /fixture dependency is missing/);
        expect(f.steps()).toHaveLength(2);
        expect(f.steps()[1]).toMatchObject({ id: "check", environment: "isolated", head, value: null });
        expect(f.receipts()[1]).toMatchObject({
          sha: head,
          status: "fail",
          meta: { stages: [{ stage: "check", exit_code: 19 }] },
        });
        expect(existsSync(invoked)).toBe(false);
      }
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("preparation sees the pinned gitlink, projected directories and isolated environment before either stage", () => {
  const f = prepareFixture();
  try {
    const pinned = addFixedGitlink(f);
    f.file(f.dir, "sub/marker", "subdirectory");
    f.commit(f.dir, "add action directory", "sub/marker");
    const { head, freeze } = f.open();
    const first = f.probe(
      "prepare:first",
      writeArtifact,
      'git("-C", "library", "rev-parse", "HEAD") + ":" + readFileSync("library/version.txt", "utf8")',
    );
    const second = f.probe("prepare:second", "", readArtifact);
    second.cwd = "service/sub";
    // A literal argv element must not be split, expanded or passed through a shell.
    second.argv.push("--", "literal with spaces $HOME");
    f.configure(
      {
        first,
        second,
        check: f.probe("stage:check", "", readArtifact, "verify"),
        test: f.probe("stage:test", "", readArtifact, "verify"),
      },
      { environment: "isolated", prepare: ["first", "second"] },
    );
    for (const offline of [false, true]) {
      const result = verifyPass(f.verify(...(offline ? ["--offline"] : [])));
      expect(result).toMatchObject({ ok: true, head });
      const steps = f.steps().slice(-4);
      expect(steps.map(({ id }) => id)).toEqual([
        "prepare:first",
        "prepare:second",
        "stage:check",
        "stage:test",
      ]);
      expect(steps[0].value).toBe(pinned + ":pinned submodule");
      expect(steps.slice(1).map(({ value }) => value)).toEqual(["prepared", "prepared", "prepared"]);
      expect(steps[1].args).toEqual(["literal with spaces $HOME"]);
      const checkout = steps[0].checkout;
      expect(checkout).not.toBe(f.dir);
      expect(steps.map(({ cwd }) => cwd)).toEqual([checkout, join(checkout, "sub"), checkout, checkout]);
      for (const step of steps) {
        expect(step).toMatchObject({
          checkout,
          head,
          sha: head,
          environment: "isolated",
          noSystem: "1",
          hostHomeVisible: false,
          hostTmpVisible: false,
        });
        expect(step.home).not.toBe(realpathSync(f.s.home));
        expect(step.tmp).not.toBe(f.tmp);
        for (const path of [step.checkout, step.home, step.tmp]) expect(existsSync(path)).toBe(false);
      }
      expect(steps.slice(0, 2).map(({ offline }) => offline)).toEqual(
        offline ? ["1", "1"] : [undefined, undefined],
      );
      expect(steps.slice(2).map(({ stage, activeSha }) => [stage, activeSha])).toEqual([
        ["check", head],
        ["test", head],
      ]);
      const receipt = f.receipts().at(-1);
      expect(receipt).toMatchObject({
        sha: head,
        status: "pass",
        meta: { environment: "isolated", freeze_seq: freeze },
      });
      expect(receipt?.meta.stages.map(({ stage, exit_code }) => [stage, exit_code])).toEqual([
        ["check", 0],
        ["test", 0],
      ]);
      expect(readFileSync(join(f.dir, "library/version.txt"), "utf8")).toBe("pinned submodule");
      expect(f.git(join(f.dir, "library"), "rev-parse", "HEAD")).toBe(pinned);
      expect(readFileSync(join(f.s.home, "operator-home"), "utf8")).toBe("operator home");
      expect(readFileSync(join(f.tmp, "operator-tmp"), "utf8")).toBe("operator tmp");
      expect(existsSync(join(f.dir, "node_modules"))).toBe(false);
      f.expectCleaned();
    }
    expect(f.steps()).toHaveLength(8);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

for (const fault of ["missing input", "missing program", "nonzero exit", "timeout"] as const) {
  test("isolated preparation reports and short circuits on " +
    fault +
    ", then passes on the same SHA", () => {
    const f = prepareFixture();
    try {
      const { head, freeze } = f.open();
      const secret = "prepareSyntheticSecretOnly";
      const secretOutput =
        'console.log("PREPARE_NORMAL_MARKER"); console.error("API_TOKEN=prepareSynthetic" + "SecretOnly");';
      const first = f.probe("first");
      const second = f.probe("second");
      const check = f.probe("check", "", "null", "verify");
      const actions = { first, second, check };
      const settings = { environment: "isolated" as const, prepare: ["first", "second"] };
      let diagnostic: RegExp;
      switch (fault) {
        case "missing input":
          first.cwd = ".workbench/actions";
          first.inputs = ["declared.txt"];
          diagnostic = /(?:declared.txt|inputs)/i;
          break;
        case "missing program":
          first.argv[0] = "absent-prepare-runner";
          diagnostic = /absent-prepare-runner/;
          break;
        case "nonzero exit":
          first.argv[2] += secretOutput + "process.exit(23);";
          diagnostic = /first|prepare/i;
          break;
        case "timeout":
          first.argv[2] += secretOutput + "await Bun.sleep(30_000);";
          diagnostic = /timed out|timeout/i;
          break;
      }
      const executes = fault === "nonzero exit" || fault === "timeout";
      f.configure(actions, { ...settings, prepare_timeout_ms: fault === "timeout" ? 400 : 4000 });
      const human = verifyFail(f.verify(), diagnostic);
      expect(human).not.toContain(secret);
      const failedRun = f.receipts();
      expect(failedRun.some(({ status }) => status === "pass")).toBe(false);
      expect(JSON.stringify(failedRun)).not.toContain(secret);
      if (executes) {
        expect(human).toContain("first");
        expect(f.steps()).toEqual([expect.objectContaining({ id: "first", environment: "isolated", head })]);
        expect(f.steps()[0].checkout).not.toBe(f.dir);
        expect(existsSync(f.steps()[0].checkout)).toBe(false);
        expect(f.logs()).toContain("PREPARE_NORMAL_MARKER");
        expect(f.logs()).not.toContain(secret);
        expect(failedRun.at(-1)).toMatchObject({ sha: head, status: "fail", meta: { freeze_seq: freeze } });
      } else {
        expect(f.steps()).toEqual([]);
      }
      f.expectCleaned();

      if (fault === "missing input") {
        f.file(f.adapters, "declared.txt", "restored input");
      } else {
        actions.first = f.probe("first");
      }
      f.configure(actions, settings);
      verifyPass(f.verify());
      expect(
        f
          .steps()
          .slice(-3)
          .map(({ id }) => id),
      ).toEqual(["first", "second", "check"]);
      expect(f.steps().every((step) => step.head === head && step.checkout !== f.dir)).toBe(true);
      expect(f.receipts().at(-1)).toMatchObject({ status: "pass", sha: head, meta: { freeze_seq: freeze } });
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

for (const mutation of ["HEAD", "tracked file", "gitlink", "ignored artifact"] as const) {
  test("isolated preparation protects checkout integrity for " + mutation, () => {
    const f = prepareFixture();
    try {
      const pinned = addFixedGitlink(f);
      const { head } = f.open();
      const commands = {
        HEAD: 'git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "changed HEAD");',
        "tracked file": 'writeFileSync("tracked.txt", "mutated\\n");',
        gitlink: 'rmSync("library", {recursive: true});',
        "ignored artifact": writeArtifact,
      };
      f.configure(
        {
          mutate: f.probe("mutate", commands[mutation]),
          next: f.probe("next", "", readArtifact),
          check: f.probe("check", "", readArtifact, "verify"),
        },
        { environment: "isolated", prepare: ["mutate", "next"] },
      );
      if (mutation === "ignored artifact") {
        verifyPass(f.verify());
        expect(f.steps().map(({ id, value }) => [id, value])).toEqual([
          ["mutate", null],
          ["next", "prepared"],
          ["check", "prepared"],
        ]);
        expect(f.receipts().at(-1)).toMatchObject({ status: "pass", sha: head });
      } else {
        verifyFail(f.verify(), /changed|uncommitted|gitlink|submodule|drift/i);
        expect(f.steps().map(({ id }) => id)).toEqual(["mutate"]);
        expect(f.receipts().at(-1)).toMatchObject({ status: "fail", sha: head });
        expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
      }
      expect(f.git(f.dir, "rev-parse", "HEAD")).toBe(head);
      expect(readFileSync(join(f.dir, "tracked.txt"), "utf8")).toBe("candidate\n");
      expect(f.git(join(f.dir, "library"), "rev-parse", "HEAD")).toBe(pinned);
      expect(readFileSync(join(f.dir, "library/version.txt"), "utf8")).toBe("pinned submodule");
      expect(f.git(f.dir, "status", "--porcelain")).toBe("");
      expect(existsSync(join(f.dir, "node_modules"))).toBe(false);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T04 retries the second prepare failure in order and reuses the completed recipe", () => {
  const f = prepareFixture();
  try {
    const repair = join(f.s.root, "ready");
    const { head, freeze } = f.open();
    const actions = {
      first: f.probe("first"),
      second: f.probe("second", `if (!existsSync(${JSON.stringify(repair)})) process.exit(23);`),
      check: f.probe("check", "", "null", "verify"),
    };
    f.configure(actions, { environment: "isolated", prepare: ["first", "first", "second"] });

    const output = verifyFail(f.verify(), /second/);
    expect(output).toContain("23");
    expect(f.steps().map(({ id }) => id)).toEqual(["first", "first", "second"]);
    const failed = f.receipts();
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({ sha: head, status: "fail", meta: { freeze_seq: freeze } });
    expect(failed[0].meta.failed_phase).toBe("prepare second");
    f.expectCleaned();

    writeFileSync(repair, "ready");
    expect(verifyPass(f.verify()).reused).not.toBe(true);
    const steps = f.steps();
    expect(steps.slice(3).map(({ id }) => id)).toEqual(["first", "first", "second", "check"]);
    const receipts = f.receipts();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toEqual(failed[0]);
    expect(receipts[1]).toMatchObject({ sha: head, status: "pass", meta: { freeze_seq: freeze } });
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    expect(f.steps()).toEqual(steps);
    expect(f.receipts()).toEqual(receipts);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);
