import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { checkColdstartHooks } from "../helpers/coldstart-hook-contract";
import { sandbox, type Sandbox } from "../helpers/sandbox";
import {
  executable,
  globalSkillAsset,
  portableFixture,
  type PortableFixture,
  requireFailure,
  requireSuccess,
  sha256,
  version,
} from "./fixture";

let fixture: PortableFixture;
const build = sandbox();
beforeAll(() => {
  fixture = portableFixture(build);
}, 120_000);
afterAll(() => build.cleanup());

const marker = ".forge-skill-install.json";

function snapshot(path: string): unknown {
  const node = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!node) return null;
  const identity = [node.dev, node.ino, node.uid, node.mode, node.nlink];
  if (node.isSymbolicLink()) return [identity, readlinkSync(path)];
  if (node.isDirectory())
    return [
      identity,
      readdirSync(path)
        .sort()
        .map((name) => [name, snapshot(join(path, name))]),
    ];
  return [identity, node.mtimeNs, sha256(path)];
}

function portable(s: Sandbox) {
  const bin = join(s.root, "installed-bin");
  const prefix = join(s.root, "portable");
  const installer = ["/bin/bash", fixture.installer, "--prefix", prefix, "--bin-dir", bin];
  requireSuccess(s.run([...installer, "--local", fixture.archive, "--skip-codex-skill"], s.root));
  return { cli: [join(bin, "forge")], root: realpathSync(join(prefix, "current")), installer, prefix };
}

test("H01–H03 real portable installation reports the same Hooks trust contract", () => {
  const s = sandbox();
  try {
    checkColdstartHooks(s, portable(s).cli);
  } finally {
    s.cleanup();
  }
}, 120_000);

for (const layout of ["source", "portable"] as const) {
  test("S01–S06 standalone skill contract in " + layout + " layout", () => {
    const s = sandbox();
    try {
      const installed = layout === "portable" ? portable(s) : undefined;
      const root = installed?.root ?? fixture.source;
      const cli = installed?.cli ?? ["bun", join(root, "dist/cli.js")];
      const source = join(root, globalSkillAsset);
      const bytes = readFileSync(source);
      const codex = realpathSync(s.home) + "/custom-codex";
      const target = join(codex, "skills/forge-kit");
      const skill = join(target, "SKILL.md");
      const record = join(target, marker);
      const invoke = (...args: string[]) => s.run([...cli, "skill", ...args], s.root);
      const json = (...args: string[]) => JSON.parse(requireSuccess(invoke(...args, "--json")));
      const status = (expected: string) =>
        expect(json("status")).toMatchObject({ status: expected, tag: "v" + version, path: skill });
      const publish = (expected: string, ...args: string[]) =>
        expect(json("install", ...args)).toMatchObject({ status: expected, tag: "v" + version, path: skill });
      const clean = () => {
        expect(readdirSync(codex)).toEqual(["skills"]);
        expect(readdirSync(join(codex, "skills")).sort()).toEqual(["forge-kit", "other"]);
      };
      const checkManaged = () => {
        expect(readFileSync(skill)).toEqual(bytes);
        expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({
          format: 1,
          product: "forge-kit/global-codex-skill",
          tag: "v" + version,
          sha256: sha256(source),
          mode: 0o644,
        });
        for (const [path, mode] of [
          [skill, 0o644],
          [record, 0o600],
        ] as const) {
          const node = lstatSync(path);
          expect(node.isFile()).toBe(true);
          expect(node.mode & 0o7777).toBe(mode);
          expect(node.nlink).toBe(1);
          expect(node.uid).toBe(process.getuid!());
        }
        expect(lstatSync(target).uid).toBe(process.getuid!());
        expect(readdirSync(target).sort()).toEqual([marker, "SKILL.md"]);
        clean();
      };

      expect(s.ok([...cli, "--version"], s.root).trim()).toBe(version);
      expect(requireSuccess(invoke("--help"))).toMatch(/status[\s\S]*install/);
      expect(requireSuccess(invoke("status", "--help"))).toContain("--json");
      expect(requireSuccess(invoke("install", "--help"))).toMatch(/--force/);
      expect(requireSuccess(invoke("install", "--help"))).toContain("--json");
      expect(s.run(["/bin/sh", "-c", "command -v codex"], s.root).code).not.toBe(0);
      const absentHome = snapshot(s.home);
      for (const value of [undefined, ""]) {
        if (value === undefined) delete s.env.CODEX_HOME;
        else s.env.CODEX_HOME = value;
        for (const action of ["status", "install"]) {
          requireFailure(invoke(action, "--json"), /codex/i);
          requireFailure(invoke(action), /CODEX_HOME/);
          expect(snapshot(s.home)).toEqual(absentHome);
        }
      }

      s.env.CODEX_HOME = codex;
      const other = join(codex, "skills/other");
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "SKILL.md"), "other skill");
      const otherBefore = snapshot(other);
      const before = snapshot(codex);
      status("missing");
      expect(requireSuccess(invoke("status"))).toMatch(/missing|not installed/i);
      expect(snapshot(codex)).toEqual(before);
      publish("installed");
      checkManaged();
      const first = snapshot(codex);
      status("current");
      expect(requireSuccess(invoke("status"))).toMatch(/current|up.to.date/i);
      publish("unchanged");
      expect(requireSuccess(invoke("install"))).toMatch(/unchanged|already|current/i);
      expect(snapshot(codex)).toEqual(first);

      // Existing installer-compatible old record and content.
      writeFileSync(skill, '---\nname: forge-kit\ndescription: "Previous fixture"\n---\nOld instructions\n');
      writeFileSync(
        record,
        JSON.stringify({
          format: 1,
          product: "forge-kit/global-codex-skill",
          tag: "v0.13.17",
          sha256: sha256(skill),
          mode: 0o644,
        }),
      );
      const old = snapshot(codex);
      status("update_available");
      expect(snapshot(codex)).toEqual(old);
      publish("updated");
      checkManaged();
      const current = snapshot(target);
      publish("updated", "--force");
      checkManaged();
      expect(snapshot(target)).not.toEqual(current);
      const forced = snapshot(codex);
      publish("unchanged");
      expect(snapshot(codex)).toEqual(forced);

      // S04/S05: distinct ownership and path protection mechanisms, including links.
      const outside = join(s.root, "sentinel");
      writeFileSync(outside, "sentinel");
      for (const [kind, corrupt] of [
        ["unmanaged", () => rmSync(record)],
        ["modified", () => writeFileSync(skill, "local edit")],
        ["bad record", () => writeFileSync(record, "{}")],
        ["wrong mode", () => chmodSync(skill, 0o600)],
        ["extra file", () => writeFileSync(join(target, "notes"), "user data")],
        [
          "file symlink",
          () => {
            rmSync(skill);
            symlinkSync(outside, skill);
          },
        ],
        [
          "hardlink",
          () => {
            rmSync(skill);
            linkSync(outside, skill);
          },
        ],
        [
          "target symlink",
          () => {
            rmSync(target, { recursive: true });
            symlinkSync(other, target);
          },
        ],
      ] as const) {
        corrupt();
        const original = [snapshot(codex), snapshot(outside)];
        status("conflict");
        expect([snapshot(codex), snapshot(outside)], kind).toEqual(original);
        for (const args of [[], ["--force"]]) {
          requireFailure(invoke("install", ...args), /skill|codex|unmanaged|ownership|conflict/i);
          expect([snapshot(codex), snapshot(outside)], kind).toEqual(original);
        }
        rmSync(target, { recursive: true, force: true });
        publish("installed");
        checkManaged();
      }
      const discovery = join(s.home, ".agents/skills");
      mkdirSync(discovery, { recursive: true });
      writeFileSync(join(discovery, "sentinel"), "fixture");
      for (const overlap of [discovery, root, installed?.prefix].filter(Boolean) as string[]) {
        s.env.CODEX_HOME = join(overlap, "new-root");
        const original = snapshot(overlap);
        requireFailure(invoke("install", "--force"), /overlap|conflict|protected/i);
        expect(snapshot(overlap)).toEqual(original);
      }
      const alias = join(s.root, "discovery-alias");
      symlinkSync(discovery, alias);
      s.env.CODEX_HOME = join(alias, "new-root");
      const aliasBefore = [snapshot(alias), snapshot(discovery)];
      requireFailure(invoke("install", "--force"), /symlink|overlap|conflict|protected/i);
      expect([snapshot(alias), snapshot(discovery)]).toEqual(aliasBefore);
      s.env.CODEX_HOME = codex;
      expect(snapshot(other)).toEqual(otherBefore);

      const heldLock = join(codex, "skills/.forge-skill-install-lock");
      mkdirSync(heldLock);
      const locked = snapshot(codex);
      requireFailure(invoke("install", "--force"), /lock|exist|create/i);
      expect(snapshot(codex)).toEqual(locked);
      rmSync(heldLock, { recursive: true });
      publish("unchanged");
      checkManaged();

      // S06: mutate only this private build/installation; a valid old target must survive.
      writeFileSync(skill, '---\nname: forge-kit\ndescription: "Previous fixture"\n---\nOld instructions\n');
      writeFileSync(
        record,
        JSON.stringify({
          format: 1,
          product: "forge-kit/global-codex-skill",
          tag: "v0.13.17",
          sha256: sha256(skill),
          mode: 0o644,
        }),
      );
      const oldTarget = snapshot(codex);
      try {
        for (const invalid of [null, "", "invalid metadata"]) {
          if (invalid === null) rmSync(source);
          else writeFileSync(source, invalid);
          requireFailure(invoke("install", "--force"), /skill|metadata|source/i);
          expect(snapshot(codex)).toEqual(oldTarget);
        }
      } finally {
        writeFileSync(source, bytes);
      }
      publish("updated");
      checkManaged();

      // CLI detection without CODEX_HOME locates the default path.
      delete s.env.CODEX_HOME;
      executable(join(s.bin, "codex"), '#!/bin/sh\nprintf "codex-cli 1.2.3\\n"\n');
      expect(s.run(["/bin/sh", "-c", "command -v codex"], s.root).code).toBe(0);
      const defaultResult = json("install");
      expect(defaultResult.status).toBe("installed");
      expect(readFileSync(join(s.home, ".codex/skills/forge-kit/SKILL.md"))).toEqual(bytes);
      s.env.CODEX_HOME = codex;

      // Installer's public uninstall must accept the new standalone record.
      if (installed) {
        requireSuccess(s.run([...installed.installer, "--uninstall", "--install-codex-skill"], s.root));
        expect(snapshot(target)).toBeNull();
        expect(snapshot(other)).toEqual(otherBefore);
      }
    } finally {
      s.cleanup();
    }
  }, 120_000);
}
