import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type Sandbox, sandbox } from "../helpers/sandbox";
import {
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

function identity(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  return { dev: dev.toString(), ino: ino.toString() };
}

function snapshot(root: string) {
  return [".", ...entries(root)].map((relative) => {
    const path = join(root, relative);
    const stat = lstatSync(path);
    return [
      relative,
      stat.mode,
      stat.isSymbolicLink() ? readlinkSync(path) : stat.isDirectory() ? null : sha256(path),
    ];
  });
}

function setup(env: Sandbox) {
  const prefix = join(env.root, "portable");
  const bin = join(env.root, "installed-bin");
  const forge = join(bin, "forge");
  executable(join(env.bin, "codex"), '#!/bin/bash\nprintf "codex-cli 1.2.3\\n"\n');
  const command = ["/bin/bash", fixture.installer, "--prefix", prefix, "--bin-dir", bin];
  return {
    prefix,
    forge,
    install: [...command, "--local", fixture.archive, "--install-codex-skill"],
    skip: [...command, "--local", fixture.archive, "--skip-codex-skill"],
    uninstall: [...command, "--uninstall"],
  };
}

function expectInstalled(root: string) {
  const skill = join(root, "skills/forge-kit");
  expect(entries(skill)).toEqual([".forge-skill-install.json", "SKILL.md"]);
  expect(readFileSync(join(skill, "SKILL.md"))).toEqual(
    readFileSync(join(fixture.contents, globalSkillAsset)),
  );
  const record = JSON.parse(readFileSync(join(skill, ".forge-skill-install.json"), "utf8"));
  expect(record).toMatchObject({ format: 1, tag: `v${version}`, sha256: sha256(join(skill, "SKILL.md")) });
}

// Run the same test on another real volume by pointing TMPDIR at its writable mount.
test("T07: release alias overlap follows actual filesystem identity", () => {
  const env = sandbox();
  try {
    const { prefix, forge, install, skip, uninstall } = setup(env);
    requireSuccess(env.run(skip));
    const release = join(prefix, "releases", `v${version}`);
    const alias = join(prefix, "Releases", `v${version}`);
    expect(existsSync(join(release, ".forge-install.json"))).toBe(true);
    const before = snapshot(release);
    const probe = join(prefix, "case-probe");
    writeFileSync(probe, "probe");
    const caseSensitive = !existsSync(join(prefix, "CASE-PROBE"));
    if (caseSensitive) mkdirSync(alias, { recursive: true });
    const releaseIdentity = identity(release);
    const aliasIdentity = identity(alias);
    console.info("T07 volume identity", { caseSensitive, release: releaseIdentity, alias: aliasIdentity });
    if (process.env.FORGE_TEST_EXPECT_CASE_SENSITIVE !== undefined) {
      expect(String(caseSensitive)).toBe(process.env.FORGE_TEST_EXPECT_CASE_SENSITIVE);
    }

    env.env.CODEX_HOME = alias;
    if (caseSensitive) {
      expect(aliasIdentity).not.toEqual(releaseIdentity);
      requireSuccess(env.run(install));
      expectInstalled(alias);
      const installed = snapshot(alias);
      requireSuccess(env.run(install));
      expect(snapshot(alias)).toEqual(installed);
    } else {
      expect(aliasIdentity).toEqual(releaseIdentity);
      requireFailure(env.run(install), /overlap/i);
      expect(snapshot(release)).toEqual(before);
      expect(existsSync(join(release, "skills"))).toBe(false);
      expect(env.ok([forge, "--version"]).trim()).toBe(version);

      // The optional step's failure must leave a functional installation that can be retried.
      env.env.CODEX_HOME = join(env.root, "safe-codex");
      requireSuccess(env.run(install));
      expectInstalled(env.env.CODEX_HOME);
    }

    expect(snapshot(release)).toEqual(before);
    expect(env.ok([forge, "--version"]).trim()).toBe(version);
    requireSuccess(env.run(uninstall));
    expect(existsSync(forge)).toBe(false);
    expect(existsSync(release)).toBe(false);
    expect(existsSync(join(env.env.CODEX_HOME, "skills/forge-kit"))).toBe(false);
  } finally {
    env.cleanup();
  }
}, 120_000);

test("T07: effective Codex root aliasing .agents preserves user assets even with valid Forge ownership evidence", () => {
  const env = sandbox();
  try {
    const { forge, install, uninstall } = setup(env);
    requireSuccess(env.run(install));
    const agents = join(env.home, ".agents");
    renameSync(join(env.home, ".codex"), agents);
    expectInstalled(agents);
    mkdirSync(join(agents, "skills/personal"));
    writeFileSync(join(agents, "skills/personal/SKILL.md"), "user-owned skill");
    const before = snapshot(agents);

    // Exercise a differently cased alias on insensitive volumes and the exact path otherwise.
    const alias = join(env.home, ".Agents");
    env.env.CODEX_HOME = existsSync(alias) ? alias : agents;
    expect(identity(env.env.CODEX_HOME)).toEqual(identity(agents));
    requireFailure(env.run(install), /overlap/i);
    expect(snapshot(agents)).toEqual(before);
    expect(env.ok([forge, "--version"]).trim()).toBe(version);

    const output = requireSuccess(env.run(uninstall));
    expect(output).toMatch(/keeping.*overlap/i);
    expect(snapshot(agents)).toEqual(before);
    expect(existsSync(forge)).toBe(false);
  } finally {
    env.cleanup();
  }
}, 120_000);
