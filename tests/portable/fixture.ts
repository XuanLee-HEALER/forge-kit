import { currentVersion } from "../helpers/current-version";
import { expect } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runDocsBuild } from "../helpers/docs-build";
import { kit, type Sandbox } from "../helpers/sandbox";

export const version = currentVersion;
export const globalSkillAsset = "global-skills/forge-kit/SKILL.md";
export const releaseRoot = `forge-kit-v${version}`;
export const archiveName = `${releaseRoot}-darwin.tar.gz`;
export const licenseDigest = "b1f4919a312d4f33f129edc3f68794550bf1a4b2df12da3b1fdc842d1c441728";

export function sha256(path: string) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function just(s: Sandbox, recipe: string, cwd: string) {
  const executable = Bun.which("just");
  if (!executable) throw new Error("Portable tests require just on PATH");
  return s.run([executable, recipe], cwd);
}

export function requireSuccess(result: ReturnType<Sandbox["run"]>) {
  expect(result.code, result.out + result.err).toBe(0);
  return result.out;
}

export function requireFailure(result: ReturnType<Sandbox["run"]>, message: RegExp) {
  expect(result.code, result.out + result.err).not.toBe(0);
  expect(result.out + result.err).toMatch(message);
}

/** Build once from a private source copy with only installed dependencies shared read-only. */
export function portableFixture(s: Sandbox) {
  const source = join(s.root, "source");
  mkdirSync(source);
  for (const part of [
    "package.json",
    "kit.toml",
    "bun.lock",
    "bin",
    "core",
    "global-skills",
    "docs",
    "src",
    "scripts",
    "templates",
    "ui",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "justfile",
    ".gitignore",
    "biome.json",
  ]) {
    cpSync(join(kit, part), join(source, part), {
      recursive: true,
      filter: (path) =>
        !/(?:^|\/)(node_modules|dist|docs\/book|docs\/\.book-output\.json)(?:\/|$)/.test(path),
    });
  }
  // Both repository-only paths must exist before the actual package step.
  for (const [path, marker] of [
    ["dev-skills/book-writing/SKILL.md", "development source sentinel"],
    [".agents/skills/book-writing/SKILL.md", "development projection sentinel"],
  ]) {
    const file = join(source, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, marker);
    expect(readFileSync(file, "utf8")).toBe(marker);
  }
  symlinkSync(join(kit, "node_modules"), join(source, "node_modules"));
  s.ok(["git", "init", "-q"], source);
  s.ok(
    [
      "git",
      "add",
      "--",
      "bin",
      "core",
      "global-skills",
      "templates",
      "kit.toml",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
    ],
    source,
  );
  runDocsBuild(s, ["scripts/build.ts"], source);
  requireSuccess(just(s, "package", source));
  const output = join(source, "dist-release");
  const archive = join(output, archiveName);
  const unpack = join(s.root, "unpacked");
  mkdirSync(unpack);
  s.ok(["tar", "-xzf", archive, "-C", unpack]);
  return {
    source,
    output,
    archive,
    unpack,
    contents: join(unpack, releaseRoot),
    installer: join(source, "scripts/install.sh"),
  };
}
export type PortableFixture = ReturnType<typeof portableFixture>;

/** Make a checksum-valid negative fixture using only temporary package copies. */
export function archiveVariant(
  s: Sandbox,
  fixture: PortableFixture,
  name: string,
  edit: (root: string) => void,
  tag = version,
) {
  const workspace = join(s.root, name);
  const top = `forge-kit-v${tag}`;
  const root = join(workspace, top);
  mkdirSync(workspace);
  cpSync(fixture.contents, root, { recursive: true });
  edit(root);
  const archive = join(workspace, `${top}-darwin.tar.gz`);
  s.ok(["tar", "--format", "ustar", "--no-xattrs", "--no-acls", "-czf", archive, "-C", workspace, top]);
  writeFileSync(archive + ".sha256", `${sha256(archive)}  ${archive.split("/").at(-1)}\n`);
  return archive;
}

export function executable(path: string, contents: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents);
  chmodSync(path, 0o755);
}

export function entries(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .flatMap((entry) =>
      entry.isDirectory()
        ? [entry.name, ...entries(join(root, entry.name)).map((child) => `${entry.name}/${child}`)]
        : [entry.name],
    )
    .sort();
}

export function install(s: Sandbox, fixture: PortableFixture, args: string[]) {
  return s.run(["bash", fixture.installer, ...args]);
}

/** Simulate only downloads of the public project assets; never access the network. */
export function mockDownloads(s: Sandbox, fixture: PortableFixture) {
  const log = join(s.root, "download-log");
  s.env.DOWNLOAD_LOG = log;
  s.env.DOWNLOAD_ARCHIVE = fixture.archive;
  s.env.DOWNLOAD_SCRIPT = fixture.installer;
  executable(
    join(s.bin, "curl"),
    `#!/bin/bash
set -eu
url=""; output=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    -o|--output) output="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
printf '%s\\n' "$url" >> "$DOWNLOAD_LOG"
[[ "\${DOWNLOAD_FAIL:-}" != 1 ]] || exit 22
case "$url" in
  https://api.github.com/repos/XuanLee-HEALER/forge-kit/releases/latest) printf '{"tag_name":"v${version}"}\\n'; exit 0 ;;
  https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh) source="$DOWNLOAD_SCRIPT" ;;
  https://github.com/XuanLee-HEALER/forge-kit/releases/download/v${version}/${archiveName}) source="$DOWNLOAD_ARCHIVE" ;;
  https://github.com/XuanLee-HEALER/forge-kit/releases/download/v${version}/${archiveName}.sha256) source="\${DOWNLOAD_CHECKSUM:-$DOWNLOAD_ARCHIVE.sha256}" ;;
  *) exit 22 ;;
esac
if [[ -n "$output" ]]; then cp "$source" "$output"; else cat "$source"; fi
`,
  );
  return log;
}

/** Trace checksum commands and PATH-based tar calls while forwarding to the real system tools. */
export function traceArchiveCommands(s: Sandbox) {
  const log = join(s.root, "archive-commands");
  s.env.ARCHIVE_COMMAND_LOG = log;
  for (const name of ["shasum", "tar"]) {
    const system = Bun.which(name);
    if (!system) throw new Error(`Missing ${name}`);
    executable(
      join(s.bin, name),
      `#!/bin/bash\nprintf '%s %s\\n' '${name}' "$*" >> "$ARCHIVE_COMMAND_LOG"\nexec '${system}' "$@"\n`,
    );
  }
  return log;
}
