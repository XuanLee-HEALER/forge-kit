import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse } from "yaml";
import { type Sandbox, sandbox } from "../helpers/sandbox";
import {
  archiveVariant,
  entries,
  executable,
  globalSkillAsset,
  portableFixture,
  type PortableFixture,
  requireFailure,
  requireSuccess,
  sha256,
  version,
} from "./fixture";

const build = sandbox();
let fixture: PortableFixture;
beforeAll(() => {
  fixture = portableFixture(build);
}, 120_000);
afterAll(() => build.cleanup());
const installFlag = "--install-codex-skill";
const skipFlag = "--skip-codex-skill";
const prompt = /\[[yn]\/[yn]\]|\([yn]\/[yn]\)|\[yes\/no\]/i;

function withEnv(action: (env: Sandbox) => void) {
  const env = sandbox();
  try {
    action(env);
  } finally {
    env.cleanup();
  }
}
const prefix = (env: Sandbox) => join(env.root, "portable");
const forge = (env: Sandbox) => join(env.root, "installed-bin/forge");
const root = (env: Sandbox) => env.env.CODEX_HOME || join(env.home, ".codex");
const target = (directory: string) => join(directory, "skills/forge-kit");
const skill = (env: Sandbox) => target(root(env));
const bytes = () => readFileSync(join(fixture.contents, globalSkillAsset));
function codex(env: Sandbox, script = 'printf "codex-cli 1.2.3\\n"') {
  executable(join(env.bin, "codex"), "#!/bin/bash\n" + script + "\n");
}
function sentinel(directory: string) {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "SKILL.md"), "user skill");
  writeFileSync(join(directory, "notes.txt"), "user notes");
}
function snapshot(path: string): unknown {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  const record = (p: string) => {
    const status = lstatSync(p);
    if (status.isSymbolicLink()) return ["link", readlinkSync(p)];
    if (status.isDirectory()) return ["directory", status.mode & 0o777];
    return ["file", status.mode & 0o777, sha256(p)];
  };
  return [record(path), ...(stat.isDirectory() ? entries(path).map((p) => [p, record(join(path, p))]) : [])];
}
function invoke(
  env: Sandbox,
  args: string[] = [],
  archive = fixture.archive,
  mode = "pipe",
  answer = "",
  pipeline = false,
) {
  const options = [
    "--prefix",
    prefix(env),
    "--bin-dir",
    dirname(forge(env)),
    ...(args.includes("--uninstall") || args.includes("--help") ? [] : ["--local", archive]),
    ...args,
  ];
  const command = pipeline
    ? [
        "/bin/bash",
        "-o",
        "pipefail",
        "-c",
        'cat "$1" | /bin/bash -s -- "${@:2}"',
        "_",
        fixture.installer,
        ...options,
      ]
    : ["/bin/bash", fixture.installer, ...options];
  return env.run([
    "/usr/bin/python3",
    join(import.meta.dir, "terminal.py"),
    mode,
    answer,
    forge(env),
    version,
    ...command,
  ]);
}
function assertPortable(env: Sandbox, expected = version) {
  expect(env.ok([forge(env), "--version"]).trim()).toBe(expected);
}
function assertSkill(env: Sandbox, expected = bytes()) {
  expect(readFileSync(join(skill(env), "SKILL.md"))).toEqual(expected);
  expect(lstatSync(skill(env)).isDirectory()).toBe(true);
  expect(lstatSync(join(skill(env), "SKILL.md")).isFile()).toBe(true);
}
function assertSuccess(env: Sandbox, archive = fixture.archive, expected = version) {
  const result = invoke(env, [installFlag], archive);
  const output = requireSuccess(result) + result.err;
  expect(output).toContain(join(skill(env), "SKILL.md"));
  expect(output).toContain("$forge-kit");
  expect(output).not.toMatch(prompt);
  assertPortable(env, expected);
}
function optionalFailure(result: ReturnType<typeof invoke>, reason: RegExp) {
  requireFailure(result, reason);
  expect(result.out + result.err).toMatch(/installed forge kit|portable.*(?:installed|complete)/i);
  expect(result.out + result.err).toMatch(/skill.*(?:fail|error)|(?:fail|error).*skill/i);
}

test("T01 published metadata, exact discovery roots, and init/sync isolation", () => {
  expect(bytes()).toEqual(readFileSync(join(fixture.source, globalSkillAsset)));
  const front = /^---\r?\n([\s\S]+?)\r?\n---\r?\n([\s\S]+)$/.exec(bytes().toString());
  expect(front).not.toBeNull();
  const metadata = parse(front?.[1] ?? "");
  expect(metadata.name).toBe("forge-kit");
  expect(metadata.description).toMatch(
    /cold.start|bootstrap|initializ|first.time|setup|onboard|冷启动|初始化/i,
  );
  expect(front?.[2].trim()).toBeTruthy();
  for (const custom of [false, true])
    withEnv((env) => {
      const normal = join(env.home, ".codex");
      const other = join(env.root, "custom-codex");
      if (custom) env.env.CODEX_HOME = other;
      const untouched = custom ? normal : other;
      const agents = join(env.home, ".agents");
      sentinel(target(untouched));
      sentinel(target(agents));
      const before = [snapshot(untouched), snapshot(agents)];
      codex(env);
      assertSuccess(env);
      assertSkill(env);
      const installed = snapshot(skill(env));
      env.ok(["git", "init", "-q", env.work]);
      env.ok([forge(env), "init", env.work, "--no-ui-register"]);
      env.ok([forge(env), "sync", env.work, "--no-ui-register"]);
      const managed = join(env.work, ".agents/skills");
      for (const id of ["ready", "feature", "verify", "ship"])
        expect(existsSync(join(managed, id, "SKILL.md"))).toBe(true);
      expect(existsSync(join(managed, "forge-kit"))).toBe(false);
      expect(existsSync(join(env.work, ".codex/skills/forge-kit"))).toBe(false);
      expect(snapshot(skill(env))).toEqual(installed);
      expect([snapshot(untouched), snapshot(agents)]).toEqual(before);
    });
}, 120_000);

test("T02 skip, conflicts, noninteractive and CI defaults", () => {
  withEnv((env) => {
    const help = requireSuccess(invoke(env, ["--help"]));
    expect(help).toMatch(/--install-codex-skill.*install/i);
    expect(help).toMatch(/--skip-codex-skill.*skip/i);
    requireFailure(invoke(env, [installFlag, skipFlag]), /conflict|both|cannot.*combin|mutually exclusive/i);
    expect(snapshot(skill(env))).toBeNull();
    sentinel(skill(env));
    const before = snapshot(skill(env));
    const log = join(env.root, "codex-calls");
    codex(env, `printf called > '${log}'; exit 7`);
    requireSuccess(invoke(env, [skipFlag], fixture.archive, "tty", "none"));
    assertPortable(env);
    expect(snapshot(skill(env))).toEqual(before);
    expect(existsSync(log)).toBe(false);
    expect(requireSuccess(invoke(env, [], fixture.archive, "pipe", "y\n"))).toContain(installFlag);
    assertPortable(env);
    expect(snapshot(skill(env))).toEqual(before);
    expect(existsSync(log)).toBe(false);
    env.env.CI = "true";
    const ci = invoke(env, [], fixture.archive, "tty", "none");
    expect(requireSuccess(ci)).toContain(installFlag);
    expect(ci.out).not.toMatch(prompt);
    assertPortable(env);
    expect(snapshot(skill(env))).toEqual(before);
    expect(existsSync(log)).toBe(false);
  });
  for (const answer of ["n", "", "EOF", "maybe"])
    withEnv((env) => {
      expect(requireSuccess(invoke(env, [], fixture.archive, "tty", answer, true))).toMatch(prompt);
      assertPortable(env);
      expect(snapshot(skill(env))).toBeNull();
    });
}, 120_000);

test("T03 controlling terminal independent of script stdin, explicit install without input", () => {
  for (const answer of ["y", "yes"])
    withEnv((env) => {
      codex(env);
      const output = requireSuccess(invoke(env, [], fixture.archive, "tty", answer, true));
      expect(output).toMatch(prompt);
      expect(output).toContain(join(skill(env), "SKILL.md"));
      expect(output).toContain("$forge-kit");
      assertSkill(env);
      assertPortable(env);
      expect(requireSuccess(invoke(env, [installFlag], fixture.archive, "tty", "none"))).not.toMatch(prompt);
      assertSkill(env);
    });
}, 120_000);

test("T04 usable Codex version required; repair and retry", () => {
  withEnv((env) => {
    const probe = join(env.bin, "codex");
    for (const mode of ["missing", "nonexecutable", "nonzero", "invalid-version"]) {
      rmSync(probe, { force: true });
      if (mode === "nonexecutable") writeFileSync(probe, "#!/bin/bash\nexit 0\n", { mode: 0o600 });
      if (mode === "nonzero") codex(env, "exit 9");
      if (mode === "invalid-version") codex(env, "printf 'unknown\\n'");
      optionalFailure(
        invoke(env, [installFlag]),
        /codex[\s\S]*(missing|not found|required|unavailable|failed|invalid|version|executable|usable)/i,
      );
      assertPortable(env);
      expect(snapshot(skill(env))).toBeNull();
    }
    codex(env, 'printf "codex-cli 0.181.2-beta.1\\n"');
    assertSuccess(env);
    const before = snapshot(skill(env));
    codex(env, "exit 1");
    optionalFailure(invoke(env, [installFlag]), /codex[\s\S]*(failed|version|unavailable|usable)/i);
    assertPortable(env);
    expect(snapshot(skill(env))).toEqual(before);
    codex(env);
    assertSuccess(env);
    expect(snapshot(skill(env))).toEqual(before);
  });
}, 120_000);

function updatedArchive(env: Sandbox) {
  const [major, minor, patch] = version.split(".").map(Number);
  const updated = `${major}.${minor}.${patch + 1}`;
  const content = Buffer.concat([bytes(), Buffer.from("\nNew release.\n")]);
  const archive = archiveVariant(
    env,
    fixture,
    "upgrade",
    (release) => {
      writeFileSync(join(release, globalSkillAsset), content);
      const manifest = join(release, "kit.toml");
      writeFileSync(manifest, readFileSync(manifest, "utf8").replace(version, updated));
      executable(join(release, "bin/forge"), `#!/bin/bash\nprintf '%s\\n' '${updated}'\n`);
    },
    updated,
  );
  return { archive, updated, content };
}

test("T05 install, idempotent reinstall, upgrade, and preservation of other roots", () => {
  withEnv((env) => {
    env.env.CODEX_HOME = join(env.root, "custom");
    const untouched = [
      target(join(env.home, ".agents")),
      target(join(env.home, ".codex")),
      join(root(env), "skills/neighbor"),
    ];
    for (const path of untouched) sentinel(path);
    const before = untouched.map(snapshot);
    codex(env);
    assertSuccess(env);
    const previous = snapshot(skill(env));
    const previousPaths = entries(root(env));
    assertSuccess(env);
    expect(snapshot(skill(env))).toEqual(previous);
    const { archive, updated, content } = updatedArchive(env);
    assertSuccess(env, archive, updated);
    assertSkill(env, content);
    const upgraded = snapshot(skill(env));
    expect(upgraded).not.toEqual(previous);
    assertSuccess(env, archive, updated);
    expect(snapshot(skill(env))).toEqual(upgraded);
    expect(untouched.map(snapshot)).toEqual(before);
    expect(entries(root(env))).toEqual(previousPaths);
  });
}, 120_000);

test("T06 unmanaged paths and changed managed contents are preserved on install and uninstall", () => {
  for (const kind of ["file", "directory", "identical", "symlink", "modified", "extra", "evidence"])
    withEnv((env) => {
      codex(env);
      const current = skill(env);
      mkdirSync(dirname(current), { recursive: true });
      const external = join(env.root, "external");
      sentinel(external);
      if (kind === "file") writeFileSync(current, "user file");
      else if (kind === "directory") sentinel(current);
      else if (kind === "identical") {
        mkdirSync(current);
        writeFileSync(join(current, "SKILL.md"), bytes());
      } else if (kind === "symlink") symlinkSync(external, current);
      else {
        assertSuccess(env);
        if (kind === "modified") writeFileSync(join(current, "SKILL.md"), "modified user text");
        else if (kind === "extra") writeFileSync(join(current, "user.txt"), "user added file");
        else {
          const evidence = entries(current).find((path) => path !== "SKILL.md");
          expect(evidence).toBeDefined();
          rmSync(join(current, evidence ?? ""));
        }
      }
      const before = [snapshot(root(env)), snapshot(external)];
      optionalFailure(
        invoke(env, [installFlag]),
        /conflict|refus|unmanaged|ownership|modified|invalid|existing|not managed|already exists|not a directory|symbolic|symlink|integrity/i,
      );
      assertPortable(env);
      expect([snapshot(root(env)), snapshot(external)]).toEqual(before);
      const removed = invoke(env, ["--uninstall"]);
      expect(requireSuccess(removed) + removed.err).toMatch(
        /preserv|retain|skip|leav|keep|not remov|not managed|unmanaged|cannot prove/i,
      );
      expect([snapshot(root(env)), snapshot(external)]).toEqual(before);
      rmSync(current, { recursive: true });
      assertSuccess(env);
      assertSkill(env);
      expect(snapshot(external)).toEqual(before[1]);
    });
}, 120_000);

test("T07 blocked parent and actual atomic publication failure preserve complete targets", () => {
  withEnv((env) => {
    codex(env);
    const parent = dirname(skill(env));
    mkdirSync(dirname(parent), { recursive: true });
    writeFileSync(parent, "blocking file");
    const before = snapshot(parent);
    optionalFailure(invoke(env, [installFlag]), /directory|ENOTDIR|skill|path/i);
    expect(snapshot(parent)).toEqual(before);
    assertPortable(env);
    rmSync(parent);
    assertSuccess(env);
  });
  withEnv((env) => {
    codex(env);
    assertSuccess(env);
    const before = snapshot(root(env));
    const { archive, updated, content } = updatedArchive(env);
    const preload = join(env.root, "fail-publication.ts");
    const witness = join(env.root, "publication-witness");
    writeFileSync(
      preload,
      `
      import { mock } from "bun:test";
      import * as ffi from "bun:ffi";
      import { appendFileSync } from "node:fs";
      const original = ffi.dlopen;
      mock.module("bun:ffi", () => ({
        ...ffi,
        dlopen: (...args) => {
          const library = original(...args);
          if (!library.symbols.renameatx_np) return library;
          const rename = library.symbols.renameatx_np;
          library.symbols.renameatx_np = (...parameters) => {
            if (parameters.at(-1) === 2) {
              appendFileSync(${JSON.stringify(witness)}, "RENAME_SWAP\\n");
              return -1;
            }
            return rename(...parameters);
          };
          return library;
        },
      }));
    `,
    );
    env.env.BUN_OPTIONS = "--preload=" + preload;
    try {
      optionalFailure(invoke(env, [installFlag], archive), /rename|publish|swap|skill|exchange/i);
      expect(readFileSync(witness, "utf8")).toBe("RENAME_SWAP\n");
      expect(snapshot(root(env))).toEqual(before);
      assertPortable(env, updated);
    } finally {
      delete env.env.BUN_OPTIONS;
    }
    assertSuccess(env, archive, updated);
    assertSkill(env, content);
  });
}, 120_000);

test("T08 uninstall without Codex removes current managed target and preserves user assets", () => {
  withEnv((env) => {
    env.env.CODEX_HOME = join(env.root, "custom");
    const others = [
      target(join(env.home, ".codex")),
      target(join(env.home, ".agents")),
      join(root(env), "skills/neighbor"),
    ];
    for (const path of others) sentinel(path);
    codex(env);
    assertSuccess(env);
    const personal = join(prefix(env), "user-data");
    writeFileSync(personal, "portable user asset");
    const before = [...others, personal].map(snapshot);
    rmSync(join(env.bin, "codex"));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(requireSuccess(invoke(env, ["--uninstall"], fixture.archive, "tty", "none"))).not.toMatch(
        prompt,
      );
      expect(snapshot(skill(env))).toBeNull();
      expect(snapshot(forge(env))).toBeNull();
      expect(snapshot(join(prefix(env), "current"))).toBeNull();
      expect(snapshot(join(prefix(env), "releases", "v" + version))).toBeNull();
      expect([...others, personal].map(snapshot)).toEqual(before);
    }
  });
}, 120_000);
