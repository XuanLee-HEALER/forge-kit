import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { prepareFixture, type PrepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

/** Read the public JSON even when unrelated review evidence keeps the task unready. */
function hints(f: PrepareFixture): unknown[] {
  const result = f.call("ledger", "readiness", f.id, "--repo", "service", "--json");
  expect(JSON.parse(result.out).bindings).toHaveLength(1);
  return JSON.parse(result.out).verification_hints;
}

/** Supply an executable with an observable version and delegate to the real probe argv. */
function tool(directory: string, version: string) {
  writeFileSync(
    join(directory, "prepare-tool"),
    "#!/bin/sh\nexport PREPARE_TOOL=" + JSON.stringify(version) + '\nexec "$@"\n',
    { mode: 0o755 },
  );
}

test("same-SHA verification invalidates receipts on prepare order, argv, PATH, executable, script and inputs changes", () => {
  const f = prepareFixture();
  try {
    tool(f.s.bin, "original-path");
    const alternate = join(f.s.root, "alternate-tools");
    mkdirSync(alternate);
    tool(alternate, "alternate-path");
    f.file(f.adapters, "rules.txt", "initial rules");
    const versionScript = (version: string) =>
      f.prologue +
      `record("second", [], ${JSON.stringify(version)} + ":" + readFileSync("rules.txt", "utf8"));`;
    f.file(f.adapters, "adapter.js", versionScript("original script"));
    const first = f.probe("first", "", "env.PREPARE_TOOL");
    first.argv = ["prepare-tool", ...first.argv, "--", "initial argv"];
    // The resolved launcher receives all argv unchanged and execs the probe.
    const second = {
      purpose: "prepare" as const,
      cwd: ".workbench/actions",
      argv: [process.execPath, "./adapter.js"],
      inputs: ["rules.txt"],
    };
    const check = f.probe("check", "", "null", "verify");
    const settings = { environment: "isolated" as const, prepare: ["first", "second"] };
    f.configure({ first, second, check }, settings);
    const { head, freeze } = f.open();
    expect(hints(f)).toEqual([
      expect.objectContaining({ repo: "service", prepare_actions: ["first", "second"] }),
    ]);
    verifyPass(f.verify());
    expect(hints(f)).toEqual([]);
    expect(f.steps().map(({ id, value }) => [id, value])).toEqual([
      ["first", "original-path"],
      ["second", "original script:initial rules"],
      ["check", null],
    ]);
    expect(f.steps()[0].args).toEqual(["initial argv"]);
    const before = f.receipts();
    expect(before).toHaveLength(1);
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    expect(f.steps()).toHaveLength(3);
    expect(f.receipts()).toEqual(before);

    const changes = [
      {
        update() {
          settings.prepare = ["second", "first"];
          f.configure({ first, second, check }, settings);
        },
        expected: ["second", "first", "check"],
      },
      {
        update() {
          first.argv[first.argv.length - 1] = "modified argv";
          f.configure({ first, second, check }, settings);
        },
        expected: ["modified argv"],
      },
      {
        update() {
          f.s.env.PATH = [alternate, f.s.env.PATH].join(delimiter);
        },
        expected: ["alternate-path"],
        executionOnly: true,
      },
      {
        update() {
          tool(alternate, "changed executable at same pathname");
        },
        expected: ["changed executable at same pathname"],
        executionOnly: true,
      },
      {
        update() {
          f.file(f.adapters, "adapter.js", versionScript("modified script"));
        },
        expected: ["modified script:initial rules"],
      },
      {
        update() {
          f.file(f.adapters, "rules.txt", "changed rules");
        },
        expected: ["modified script:changed rules"],
      },
    ];
    for (const { update, expected, executionOnly } of changes) {
      const history = f.receipts();
      const count = f.steps().length;
      expect(hints(f)).toEqual([]);
      update();
      expect(hints(f)).toEqual(
        executionOnly
          ? []
          : [expect.objectContaining({ repo: "service", prepare_actions: ["second", "first"] })],
      );
      expect(verifyPass(f.verify()).reused).not.toBe(true);
      expect(hints(f)).toEqual([]);
      const steps = f.steps().slice(count);
      expect(steps.map(({ id }) => id)).toEqual(["second", "first", "check"]);
      expect(steps.flatMap(({ id, value, args }) => [id, value, ...args])).toEqual(
        expect.arrayContaining(expected),
      );
      expect(steps.every((step) => step.head === head)).toBe(true);

      const updated = f.receipts();
      expect(updated.slice(0, -1)).toEqual(history);
      expect(updated).toHaveLength(history.length + 1);
      const receipt = updated.at(-1)!;
      expect(receipt).toMatchObject({
        status: "pass",
        sha: head,
        meta: { environment: "isolated", freeze_seq: freeze },
      });
      expect(receipt.seq).toBeGreaterThan(history.at(-1)!.seq);
      expect(receipt.meta.reuse_key).toBeString();
      expect(receipt.meta.reuse_key).not.toBe(history.at(-1)!.meta.reuse_key);
      expect(receipt.meta.policy_sha256).toBeString();
      if (executionOnly) expect(receipt.meta.policy_sha256).toBe(history.at(-1)!.meta.policy_sha256);
      else expect(receipt.meta.policy_sha256).not.toBe(history.at(-1)!.meta.policy_sha256);
      f.expectCleaned();
    }
  } finally {
    f.s.cleanup();
  }
}, 75_000);

test("project preparation inputs bind H while instance inputs bind live bytes, with separate online and offline reuse", () => {
  // Use the same basename in the mounted checkout at B and both action cwd
  // directories to expose accidental reads outside the selected revision.
  const f = prepareFixture({ "rules.txt": "baseline rules" });
  try {
    f.file(f.dir, "rules.txt", "candidate rules");
    const head = f.commit(f.dir, "update candidate rules", "rules.txt");
    f.file(f.adapters, "rules.txt", "live instance rules");
    const project = {
      ...f.probe("project", "", 'readFileSync("rules.txt", "utf8")'),
      cwd: "service",
      inputs: ["rules.txt"],
    };
    const instance = {
      ...f.probe("instance", "", 'readFileSync("rules.txt", "utf8")'),
      cwd: ".workbench/actions",
      inputs: ["rules.txt"],
    };
    const check = f.probe("check", "", "null", "verify");
    f.configure({ project, instance, check }, { environment: "isolated", prepare: ["project", "instance"] });
    const task = f.open();
    expect(task.head).toBe(head);
    verifyPass(f.verify());
    const first = f.receipts()[0];
    expect(f.steps().map(({ id, value }) => [id, value])).toEqual([
      ["project", "candidate rules"],
      ["instance", "live instance rules"],
      ["check", null],
    ]);
    expect(readFileSync(join(f.source, "rules.txt"), "utf8")).toBe("baseline rules");

    f.file(f.adapters, "rules.txt", "modified instance rules");
    expect(verifyPass(f.verify()).reused).not.toBe(true);
    const online = f.receipts()[1];
    expect(online.meta.policy_sha256).not.toBe(first.meta.policy_sha256);
    expect(online.meta.reuse_key).not.toBe(first.meta.reuse_key);
    expect(
      f
        .steps()
        .slice(-3)
        .map(({ value }) => value),
    ).toEqual(["candidate rules", "modified instance rules", null]);
    expect(
      f
        .steps()
        .slice(-3)
        .map(({ offline }) => offline),
    ).toEqual([undefined, undefined, undefined]);

    expect(verifyPass(f.verify("--offline")).reused).not.toBe(true);
    const offline = f.receipts()[2];
    expect(offline.meta.policy_sha256).toBe(online.meta.policy_sha256);
    expect(offline.meta.reuse_key).not.toBe(online.meta.reuse_key);
    expect(
      f
        .steps()
        .slice(-3)
        .map(({ value }) => value),
    ).toEqual(["candidate rules", "modified instance rules", null]);
    expect(
      f
        .steps()
        .slice(-3, -1)
        .map(({ offline }) => offline),
    ).toEqual(["1", "1"]);
    expect(f.steps().every((step) => step.head === head)).toBe(true);
    expect(f.receipts().map(({ sha, status, meta }) => [sha, status, meta.freeze_seq])).toEqual([
      [head, "pass", task.freeze],
      [head, "pass", task.freeze],
      [head, "pass", task.freeze],
    ]);
    expect(verifyPass(f.verify("--offline"))).toMatchObject({ reused: true, head });
    expect(f.receipts()).toEqual([first, online, offline]);
    expect(f.steps()).toHaveLength(9);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test.each(["prepare", "stage", "parser"] as const)(
  "T03 %s tool identity changes execution reuse without changing the policy",
  (target) => {
    const f = prepareFixture();
    try {
      const first = f.probe("prepare", "", "env.PROBE_TOOL ?? null");
      const check = f.probe("check", "", "env.PROBE_TOOL ?? null", "verify");
      const parser = { purpose: "parse" as const, cwd: ".", argv: ["policy-probe"] };
      const program = target === "prepare" ? first : check;
      if (target !== "parser") program.argv.unshift("policy-probe");
      const actions = { first, check, ...(target === "parser" && { parser }) };
      f.configure(
        actions,
        { environment: "isolated", prepare: ["first"] },
        {
          check: { action: "check", ...(target === "parser" && { failure_parser: "parser" }) },
        },
      );
      const { head } = f.open();
      const entry = join(f.s.bin, "policy-probe");
      const marker = join(f.s.root, "unexpected-execution");
      const shell = (version: string) =>
        target === "parser"
          ? `#!/bin/sh\nprintf invoked >> ${JSON.stringify(marker)}\nexit 0\n# ${version}\n`
          : `#!/bin/sh\nexport PROBE_TOOL=${JSON.stringify(version)}\nexec "$@"\n`;
      const create = (name: string, version: string) => {
        const path = join(f.s.root, name);
        writeFileSync(path, shell(version), { mode: 0o755 });
        return path;
      };
      const select = (path: string) => {
        rmSync(entry, { force: true });
        symlinkSync(path, entry);
      };
      select(create("original", "v1"));
      verifyPass(f.verify());
      const baseline = f.receipts();
      const originalSteps = f.steps();
      expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
      expect(f.receipts()).toEqual(baseline);
      expect(f.steps()).toEqual(originalSteps);

      const replacement = create("replacement", "v2");
      const changed = (version: string, recovering = false) => {
        const prior = f.receipts();
        const count = f.steps().length;
        if (!recovering) expect(hints(f)).toEqual([]);
        expect(verifyPass(f.verify()).reused).not.toBe(true);
        expect(hints(f)).toEqual([]);
        expect(
          f
            .steps()
            .slice(count)
            .map(({ id, value, head }) => [id, value, head]),
        ).toEqual([
          ["prepare", target === "prepare" ? version : null, head],
          ["check", target === "stage" ? version : null, head],
        ]);
        const history = f.receipts();
        expect(history.slice(0, -1)).toEqual(prior);
        expect(history.at(-1)).toMatchObject({
          status: "pass",
          meta: {
            policy_sha256: baseline[0].meta.policy_sha256,
          },
        });
        const earlierSuccess = prior.findLast(({ status }) => status === "pass")!;
        expect(history.at(-1)!.meta.reuse_key).not.toBe(earlierSuccess.meta.reuse_key);
        expect(existsSync(marker)).toBe(false);
      };
      select(replacement);
      changed("v2");
      writeFileSync(replacement, shell("v3"));
      changed("v3");

      const steps = f.steps();
      const passes = f.receipts();
      rmSync(entry);
      verifyFail(f.verify(), /policy-probe/);
      expect(f.steps().slice(0, steps.length)).toEqual(steps);
      if (target !== "parser") expect(f.steps()).toEqual(steps);
      expect(f.receipts().filter(({ status }) => status === "pass")).toEqual(passes);

      const poison = join(f.s.work, ".workbench/runs", "forged-tool");
      f.file(
        join(f.s.work, ".workbench/runs"),
        "forged-tool",
        `#!/bin/sh\nprintf invoked >> ${JSON.stringify(marker)}\nexit 0\n`,
      );
      chmodSync(poison, 0o755);
      select(poison);
      verifyFail(f.verify(), /policy-probe|forged-tool/);
      expect(f.steps().slice(0, steps.length)).toEqual(steps);
      if (target !== "parser") expect(f.steps()).toEqual(steps);
      expect(f.receipts().filter(({ status }) => status === "pass")).toEqual(passes);
      expect(existsSync(marker)).toBe(false);

      select(create("restored", "v4"));
      changed("v4", true);
      const restored = f.receipts();
      const restoredSteps = f.steps();
      expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
      expect(f.receipts()).toEqual(restored);
      expect(f.steps()).toEqual(restoredSteps);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  },
  30_000,
);

test("T03 original PATH and fixture bytes independently isolate execution receipts", () => {
  const f = prepareFixture();
  try {
    const check = f.probe("check", "", 'readFileSync(env.FORGE_FIXTURE_INPUT, "utf8")', "verify");
    f.configure({ check }, { environment: "isolated" });
    const { head } = f.open();
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "original bytes");
    const opts = ["--fixture-env", "FORGE_FIXTURE_INPUT=" + fixture];
    verifyPass(f.verify(...opts));
    const initial = f.receipts()[0];
    f.s.env.PATH += delimiter + join(f.s.root, "independent-path");
    expect(verifyPass(f.verify(...opts)).reused).not.toBe(true);
    writeFileSync(fixture, "updated bytes");
    expect(verifyPass(f.verify(...opts)).reused).not.toBe(true);
    const receipts = f.receipts();
    expect(receipts.map(({ meta }) => meta.policy_sha256)).toEqual(Array(3).fill(initial.meta.policy_sha256));
    expect(new Set(receipts.map(({ meta }) => meta.reuse_key)).size).toBe(3);
    expect(f.steps().map(({ value }) => value)).toEqual([
      "original bytes",
      "original bytes",
      "updated bytes",
    ]);
    expect(verifyPass(f.verify(...opts))).toMatchObject({ reused: true, head });
    expect(f.receipts()).toEqual(receipts);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T03 worktree reuses the same inherited environment and reruns when it changes", () => {
  const f = prepareFixture();
  try {
    const check = f.probe("check", "", "env.BUN_INSTALL_CACHE_DIR", "verify");
    f.configure({ check }, { environment: "worktree" });
    const { head } = f.open();
    const original = join(f.s.root, "cache-before");
    const revised = join(f.s.root, "cache-after");
    f.s.env.BUN_INSTALL_CACHE_DIR = original;
    verifyPass(f.verify());
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    const history = f.receipts();
    expect(history).toHaveLength(1);
    f.s.env.BUN_INSTALL_CACHE_DIR = revised;
    expect(verifyPass(f.verify()).reused).not.toBe(true);
    const runs = f.receipts();
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual(history[0]);
    expect(runs[1].meta.policy_sha256).toBe(runs[0].meta.policy_sha256);
    expect(runs[1].meta.reuse_key).not.toBe(runs[0].meta.reuse_key);
    expect(f.steps().map(({ value }) => value)).toEqual([original, revised]);
    expect(verifyPass(f.verify())).toMatchObject({ reused: true, head });
    expect(f.receipts()).toEqual(runs);
  } finally {
    f.s.cleanup();
  }
}, 20_000);
