import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { prepareFixture, type PrepareFixture, verifyPass } from "./prepare-fixture";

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
      },
      {
        update() {
          tool(alternate, "changed executable at same pathname");
        },
        expected: ["changed executable at same pathname"],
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
    for (const { update, expected } of changes) {
      const history = f.receipts();
      const count = f.steps().length;
      expect(hints(f)).toEqual([]);
      update();
      expect(hints(f)).toEqual([
        expect.objectContaining({ repo: "service", prepare_actions: ["second", "first"] }),
      ]);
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
      for (const key of ["policy_sha256", "reuse_key"] as const) {
        expect(receipt.meta[key]).toBeString();
        expect(receipt.meta[key]).not.toBe(history.at(-1)!.meta[key]);
      }
      f.expectCleaned();
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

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
