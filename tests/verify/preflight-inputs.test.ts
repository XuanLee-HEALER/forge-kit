import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { developerGit } from "../helpers/git-tool";
import { prepareFixture, type PrepareFixture, verifyPass } from "./prepare-fixture";

function observeCheckout(f: PrepareFixture) {
  const trace = join(f.s.root, "checkout-starts");
  const git = developerGit || "/usr/bin/git";
  writeFileSync(
    join(f.s.bin, "git"),
    `#!/bin/sh\ncase "$*" in *' checkout '*|*' fetch '*|*' clone '*) printf 'checkout\\n' >> '${trace}';; esac\nexec '${git}' "$@"\n`,
    { mode: 0o755 },
  );
  return () => (existsSync(trace) ? readFileSync(trace, "utf8") : "");
}

function reject(f: PrepareFixture, result: ReturnType<PrepareFixture["verify"]>, ...required: string[]) {
  const output = result.out + result.err;
  expect(result.code).not.toBe(0);
  for (const privatePath of [f.s.root, realpathSync(f.s.root), f.s.work, f.dir, f.source]) {
    expect(output).not.toContain(privatePath);
  }
  for (const value of required) expect(output).toContain(value);
  expect(f.steps()).toEqual([]);
  expect(existsSync(f.s.probeLog)).toBe(false);
  f.expectCleaned();
}

for (const missing of ["warm", "check"] as const) {
  test(`T13 rejects absent ${missing} input in target tree despite clean ignored worktree copy`, () => {
    const input = `private/${missing}.txt`;
    const f = prepareFixture({ "private/other.txt": "committed" });
    try {
      f.file(f.dir, ".gitignore", `node_modules/\n${input}\n`);
      f.commit(f.dir, "ignore local input", ".gitignore");
      f.file(f.dir, input, "ignored local input");
      expect(f.git(f.dir, "status", "--porcelain")).toBe("");
      expect(f.git(f.dir, "ls-tree", "HEAD", "--", input)).toBe("");
      const warm = { ...f.probe("warm"), inputs: [missing === "warm" ? input : "private/other.txt"] };
      const check = {
        ...f.probe("check", "", "null", "verify"),
        inputs: [missing === "check" ? input : "private/other.txt"],
      };
      const unused = { ...f.probe("unused", "", "null", "verify"), inputs: ["private/unselected.txt"] };
      f.configure({ warm, check, unused }, { environment: "isolated", prepare: ["warm"], stages: ["check"] });
      f.open();
      const checkout = observeCheckout(f);
      reject(f, f.verify("--isolated"), missing, input);
      expect(checkout()).toBe("");
      f.git(f.dir, "add", "-f", "--", input);
      f.git(f.dir, "commit", "-m", "supply committed input");
      expect(f.git(f.dir, "status", "--porcelain")).toBe("");
      verifyPass(f.verify("--isolated"));
      expect(f.steps().map(({ id }) => id)).toEqual(["warm", "check"]);
      expect(checkout()).toContain("checkout");
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("T14 selected action and dependency stage requirements aggregate before checkout and recover with safe copies", () => {
  const f = prepareFixture();
  try {
    const names = [
      "FORGE_FIXTURE_PREP",
      "FORGE_FIXTURE_ACTION",
      "FORGE_FIXTURE_STAGE",
      "FORGE_FIXTURE_SHARED",
    ];
    const bytes = "private fixture sample bytes";
    const fixture = join(f.s.root, "private-fixture.txt");
    const absent = join(f.s.root, "absent-fixture.txt");
    const link = join(f.s.root, "fixture-link.txt");
    writeFileSync(fixture, bytes);
    symlinkSync(fixture, link);
    const warm = { ...f.probe("warm"), required_fixture_env: [names[0]] };
    const base = f.probe("base", "", `readFileSync(env.${names[2]}, "utf8")`, "verify");
    const check = {
      ...f.probe("check", "", `readFileSync(env.${names[1]}, "utf8")`, "verify"),
      required_fixture_env: [names[1], names[3]],
    };
    const extra = f.probe("extra", "", "null", "verify");
    const stages = {
      base: { action: "base", required_fixture_env: [names[2], names[3]] },
      check: { action: "check", depends_on: ["base"] },
      extra: { action: "extra", when_globs: ["never/**"], required_fixture_env: ["FORGE_FIXTURE_UNUSED"] },
    };
    f.configure(
      { warm, base, check, extra },
      { environment: "isolated", prepare: ["warm"], stages: ["base", "check", "extra"] },
      stages,
    );
    f.open();
    const checkout = observeCheckout(f);
    const args = (paths: string[]) =>
      names.flatMap((name, index) => ["--fixture-env", `${name}=${paths[index]}`]);
    const fail = (options: string[], ...expected: string[]) => {
      const result = f.verify("--isolated", ...options);
      reject(f, result, ...expected);
      expect(result.out + result.err).not.toContain(bytes);
      expect(checkout()).toBe("");
    };
    fail([], ...names);
    const dependencyOmitted = [0, 1, 3].flatMap((index) => ["--fixture-env", `${names[index]}=${fixture}`]);
    fail(dependencyOmitted, names[2]);
    fail(args([fixture, absent, absent, fixture]), names[1], names[2]);
    fail(args([fixture, link, fixture, fixture]), names[1]);
    fail(args([fixture, f.s.root, fixture, fixture]), names[1]);
    verifyPass(f.verify("--isolated", ...args([fixture, fixture, fixture, fixture])));
    expect(f.steps().map(({ id, value }) => [id, value])).toEqual([
      ["warm", null],
      ["base", bytes],
      ["check", bytes],
    ]);
    expect(f.receipts().at(-1)?.meta).toMatchObject({
      fixture_sha256: Object.fromEntries(
        names.map((name) => [name, createHash("sha256").update(bytes).digest("hex")]),
      ),
    });
    expect(checkout()).toContain("checkout");
    expect(readFileSync(fixture, "utf8")).toBe(bytes);
    const tamper = {
      ...check,
      argv: [
        ...check.argv.slice(0, -1),
        check.argv.at(-1) +
          `\nimport {chmodSync} from "node:fs"; chmodSync(env.${names[1]}, 0o600); writeFileSync(env.${names[1]}, "changed");`,
      ],
    };
    f.configure(
      { warm, base, check: tamper, extra },
      { environment: "isolated", prepare: ["warm"], stages: ["base", "check", "extra"] },
      stages,
    );
    const modified = f.verify("--isolated", ...args([fixture, fixture, fixture, fixture]));
    expect(modified.code).not.toBe(0);
    expect(modified.out + modified.err).toContain(names[1]);
    expect(readFileSync(fixture, "utf8")).toBe(bytes);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
