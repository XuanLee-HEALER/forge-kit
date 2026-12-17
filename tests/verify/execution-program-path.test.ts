import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { prepareFixture, type PrepareFixture, verifyFail, verifyPass } from "./prepare-fixture";

function poison(f: PrepareFixture, dir: string, mark: string) {
  const program = join(dir, "path-probe");
  f.file(dir, "path-probe", `#!/bin/sh\nprintf invoked >> ${JSON.stringify(mark)}\nexit 0\n`);
  chmodSync(program, 0o755);
  return program;
}

for (const [target, location] of [
  ["stage", "relative"],
  ["stage", "task"],
  ["stage", "mounted-link"],
  ["stage", "instance"],
  ["parser", "runs-link"],
] as const) {
  test(`T05 worktree rejects a ${target} tool selected via ${location}`, () => {
    const f = prepareFixture({ "nested/marker": "action cwd" });
    try {
      const shell = join(f.s.bin, "path-probe");
      writeFileSync(shell, '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
      const failure = join(f.s.root, "fail-check");
      const check = f.probe(
        "check",
        `if (existsSync(${JSON.stringify(failure)})) { console.error("original fixture failure"); process.exit(23); }`,
        "null",
        "verify",
      );
      const downstream = f.probe("downstream", "", "null", "verify");
      check.cwd = "service/nested";
      const parser = { purpose: "parse" as const, cwd: "service/nested", argv: ["path-probe"] };
      if (target === "stage") check.argv.unshift("path-probe");
      f.configure(
        { check, downstream, ...(target === "parser" && { parser }) },
        { environment: "worktree" },
        {
          check: { action: "check", ...(target === "parser" && { failure_parser: "parser" }) },
        },
      );
      f.open();
      verifyPass(f.verify());
      const initial = f.receipts();
      const probe = f.steps();
      const mark = join(f.s.root, "unexpected-execution");
      const external = join(f.s.root, "external-link");
      mkdirSync(external);
      const directories = {
        relative: join(f.dir, "nested/node_modules"),
        task: join(f.dir, "node_modules"),
        "mounted-link": join(f.source, "node_modules"),
        instance: join(f.s.work, ".workbench", "mutable-tools"),
        "runs-link": join(f.s.work, ".workbench/runs", "tools"),
      };
      const program = poison(f, directories[location], mark);
      if (target === "parser") {
        writeFileSync(
          program,
          `#!/bin/sh
printf invoked >> ${JSON.stringify(mark)}
printf '%s\\n' '{"version":1,"failures":["forged"]}'\n`,
        );
        writeFileSync(failure, "fail the real stage");
      }
      if (location.endsWith("-link")) symlinkSync(program, join(external, "path-probe"));
      const path =
        location === "relative"
          ? "node_modules"
          : location.endsWith("-link")
            ? external
            : directories[location];
      f.s.env.PATH = [path, f.s.env.PATH].join(delimiter);
      const selected = Bun.which("path-probe", { cwd: join(f.dir, "nested"), PATH: f.s.env.PATH });
      expect(selected).not.toBeNull();
      expect(realpathSync(selected!)).toBe(realpathSync(program));
      if (target === "parser") {
        verifyFail(f.verify(), /original fixture failure|path-probe|program|executable/i);
        const steps = f.steps();
        expect(steps.slice(0, probe.length)).toEqual(probe);
        expect(steps.slice(probe.length).every(({ id }) => id === "check")).toBe(true);
        for (const receipt of f.receipts().slice(initial.length)) {
          for (const result of receipt.meta.stages) expect(result).not.toHaveProperty("failure_fingerprint");
        }
      } else {
        verifyFail(f.verify(), /path-probe|program|executable/i);
        expect(f.steps()).toEqual(probe);
      }
      expect(f.receipts().filter(({ status }) => status === "pass")).toEqual(initial);
      expect(existsSync(mark)).toBe(false);
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

for (const location of ["task", "runs-link"] as const) {
  test("T06 isolated preparation rejects an external-looking program in " + location, () => {
    const f = prepareFixture();
    try {
      const mark = join(f.s.root, "unexpected-execution");
      const dir = location === "task" ? join(f.dir, "node_modules") : join(f.s.work, ".workbench/runs/tools");
      const program = poison(f, dir, mark);
      const external = join(f.s.root, "external-link");
      mkdirSync(external);
      symlinkSync(program, join(external, "path-probe"));
      f.s.env.PATH = [location === "task" ? dir : external, f.s.env.PATH].join(delimiter);
      const first = f.probe("first");
      first.argv.unshift("path-probe");
      f.configure(
        { first, check: f.probe("check", "", "null", "verify") },
        {
          environment: "isolated",
          prepare: ["first"],
        },
      );
      f.open();

      verifyFail(f.verify(), /path-probe|program|executable/i);
      expect(f.steps()).toEqual([]);
      expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
      expect(existsSync(mark)).toBe(false);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

for (const when of ["prepare", "stage", "publish", "untracked-shadow"] as const) {
  test("T06 isolated " + when + " rejects program drift after the execution was bound", () => {
    const f = prepareFixture();
    try {
      const program = join(f.s.bin, "path-probe");
      const mark = join(f.s.root, "unexpected-execution");
      const launcher = '#!/bin/sh\nexec "$@"\n';
      const replacement = `#!/bin/sh\nprintf invoked >> ${JSON.stringify(mark)}\nexit 0\n`;
      writeFileSync(program, launcher, { mode: 0o755 });
      const swap =
        when === "untracked-shadow"
          ? `mkdirSync(join(checkout, "node_modules"), {recursive: true});
           writeFileSync(join(checkout, "node_modules/path-probe"), ${JSON.stringify(replacement)}, {mode: 0o755});`
          : `writeFileSync(${JSON.stringify(program)}, ${JSON.stringify(replacement)});`;
      const mutate = f.probe("mutate", swap);
      const next = f.probe("next");
      const check = f.probe("check", when === "publish" ? swap : "", "null", "verify");
      (when === "prepare" ? next : check).argv.unshift("path-probe");
      if (when === "untracked-shadow") f.s.env.PATH = ["node_modules", f.s.env.PATH].join(delimiter);
      f.configure(
        { mutate, next, check },
        {
          environment: "isolated",
          prepare: when === "prepare" ? ["mutate", "next"] : when === "publish" ? [] : ["mutate"],
        },
      );
      const { head } = f.open();

      verifyFail(f.verify(), /path-probe|program|executable|changed/i);
      expect(f.steps()).toEqual([
        expect.objectContaining({ id: when === "publish" ? "check" : "mutate", head }),
      ]);
      expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
      expect(existsSync(mark)).toBe(false);
      f.expectCleaned();
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T06 isolated PATH rejects a selected symlink that escapes the target commit", () => {
  const f = prepareFixture();
  try {
    const mark = join(f.s.root, "unexpected-execution");
    const outside = poison(f, join(f.s.root, "outside"), mark);
    mkdirSync(join(f.dir, "tools"));
    symlinkSync(outside, join(f.dir, "tools/path-probe"));
    f.commit(f.dir, "track escaping link", "tools/path-probe");
    f.s.env.PATH = ["tools", f.s.env.PATH].join(delimiter);
    const first = f.probe("first");
    first.argv.unshift("path-probe");
    f.configure(
      { first, check: f.probe("check", "", "null", "verify") },
      {
        environment: "isolated",
        prepare: ["first"],
      },
    );
    f.open();
    verifyFail(f.verify(), /symlink|outside|locked executable/i);
    expect(f.steps()).toEqual([]);
    expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
    expect(existsSync(mark)).toBe(false);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T06 isolated preflight rejects a relative PATH program whose committed mode is non-executable", () => {
  const f = prepareFixture();
  try {
    const mark = join(f.s.root, "unexpected-execution");
    const program = poison(f, join(f.dir, "tools"), mark);
    chmodSync(program, 0o644);
    f.commit(f.dir, "track a non-executable program", "tools/path-probe");
    expect(f.git(f.dir, "ls-tree", "HEAD", "tools/path-probe")).toMatch(/^100644 blob /);
    f.s.env.PATH = ["tools", f.s.env.PATH].join(delimiter);
    const first = f.probe("first");
    first.argv.unshift("path-probe");
    f.configure(
      { first, check: f.probe("check", "", "null", "verify") },
      { environment: "isolated", prepare: ["first"] },
    );
    f.open();
    verifyFail(f.verify(), /path-probe/);
    expect(f.steps()).toEqual([]);
    expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
    expect(existsSync(mark)).toBe(false);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("T06 isolated preparation cannot launch a replaced pinned PATH program", () => {
  const f = prepareFixture();
  try {
    const mark = join(f.s.root, "unexpected-execution");
    const directory = join(f.dir, "tools");
    f.file(directory, "path-probe", '#!/bin/sh\nexec "$@"\n');
    chmodSync(join(directory, "path-probe"), 0o755);
    const head = f.commit(f.dir, "track an executable program", "tools/path-probe");
    f.s.env.PATH = ["tools", f.s.env.PATH].join(delimiter);
    const replacement = `#!/bin/sh\nprintf invoked >> ${JSON.stringify(mark)}\nexit 0\n`;
    const first = f.probe(
      "first",
      `writeFileSync(join(checkout, "tools/path-probe"), ${JSON.stringify(replacement)});`,
    );
    const second = f.probe("second");
    second.argv.unshift("path-probe");
    f.configure(
      { first, second, check: f.probe("check", "", "null", "verify") },
      { environment: "isolated", prepare: ["first", "second"] },
    );
    f.open();
    verifyFail(f.verify(), /changed|uncommitted|integrity|path-probe/i);
    expect(f.steps()).toEqual([expect.objectContaining({ id: "first", head })]);
    expect(f.receipts().some(({ status }) => status === "pass")).toBe(false);
    expect(existsSync(mark)).toBe(false);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);
