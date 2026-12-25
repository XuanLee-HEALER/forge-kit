#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'HELP'
Install Forge Kit for macOS (Codex-first).

Usage: install.sh [options]
  --version <version>  Release version (FORGE_VERSION; default: latest)
  --prefix <path>      Installation root (FORGE_HOME; default: ~/.local/share/forge-kit)
  --bin-dir <path>     Directory for forge (FORGE_BIN_DIR; default: ~/.local/bin)
  --local <tarball>    Install a local portable archive without downloads
  --sha256 <file>      Checksum file (default: <tarball>.sha256 for --local)
  --uninstall          Remove this installation's managed files
  --help               Show this help

Requires macOS, Git, and Bun >= 1.4.4. OpenAI Codex is required for the
workbench workflow.
HELP
}

version="${FORGE_VERSION:-}"
prefix="${FORGE_HOME:-$HOME/.local/share/forge-kit}"
bin_dir="${FORGE_BIN_DIR:-$HOME/.local/bin}"
archive=""
checksum=""
uninstall=false
die() { printf 'Install failed: %s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --uninstall) uninstall=true; shift ;;
    --version|--prefix|--bin-dir|--local|--sha256)
      [[ $# -ge 2 && -n "$2" && "$2" != --* ]] || die "Missing value for $1"
      case "$1" in
        --version) version="$2" ;;
        --prefix) prefix="$2" ;;
        --bin-dir) bin_dir="$2" ;;
        --local) archive="$2" ;;
        --sha256) checksum="$2" ;;
      esac
      shift 2 ;;
    *) die "Unknown option: $1" ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || die "Forge Kit supports macOS (Darwin) only."
command -v git >/dev/null || die "Git is required. Install with xcode-select --install."
git --version >/dev/null 2>&1 || die "Git is required and must be usable. Install with xcode-select --install."
command -v bun >/dev/null || die "Bun >= 1.4.4 is required. See https://bun.sh/docs/installation."
printf '%s\n' 'OpenAI Codex is required for the Forge Kit workbench workflow.'

# Keep the portable installer standalone, including when Bash reads it from stdin.
exec bun - "$version" "$prefix" "$bin_dir" "$archive" "$checksum" "$uninstall" <<'TS'
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const [requested, prefixArg, binArg, localArchive, checksumArg, uninstallArg] = process.argv.slice(2);
const releasePattern = /^v\d+\.\d+\.\d+$/;
const marker = ".forge-install.json";
const repo = "XuanLee-HEALER/forge-kit";
const cleanup = [];
const rollback = [];
let child;
let interrupted = "";
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    interrupted = signal;
    child?.kill();
  });
}

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}
function status(path) {
  return fs.lstatSync(path, { throwIfNoEntry: false });
}
function checkSignal() {
  requireThat(!interrupted, `Interrupted by ${interrupted}`);
}
function normalizeVersion(value) {
  const tag = value.startsWith("v") ? value : `v${value}`;
  requireThat(releasePattern.test(tag), `Invalid release version: ${value}`);
  return tag;
}
async function command(args, options = {}) {
  checkSignal();
  child = Bun.spawn(args, { stdout: "pipe", stderr: "inherit", ...options });
  const output = await new Response(child.stdout).text();
  const code = await child.exited;
  child = undefined;
  checkSignal();
  requireThat(code === 0, `${args[0]} failed (exit ${code})`);
  return output.trim();
}
function hash(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

// Resolve macOS's system aliases while refusing user-controlled directory symlinks.
function directoryPath(input) {
  const path = resolve(input);
  function physical(directory) {
    if (directory === "/") return directory;
    const parent = physical(dirname(directory));
    const target = join(parent, basename(directory));
    const node = status(target);
    if (node?.isSymbolicLink()) {
      requireThat(["/var", "/tmp", "/etc"].includes(target), `Unexpected directory symlink: ${target}`);
      return fs.realpathSync(target);
    }
    requireThat(!node || node.isDirectory(), `Expected a directory: ${target}`);
    return target;
  }
  return physical(path);
}
// The default installation and Rex session registry share a dedicated private prefix.
function restrictPrivatePrefix(directory) {
  const visible = status(directory);
  const fd = fs.openSync(directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try {
    const opened = fs.fstatSync(fd);
    requireThat(visible?.dev === opened.dev && visible.ino === opened.ino &&
      opened.isDirectory() && opened.uid === process.getuid() &&
      (opened.mode & 0o7722) === 0o700,
      "Unsafe Forge Kit data directory; inspect its ownership and permissions");
    if ((opened.mode & 0o7777) !== 0o700) fs.fchmodSync(fd, 0o700);
    const current = status(directory);
    requireThat(current?.dev === opened.dev && current.ino === opened.ino &&
      (current.mode & 0o7777) === 0o700, "Forge Kit data directory changed");
  } finally {
    fs.closeSync(fd);
  }
}
function lock(directory) {
  const path = join(directory, ".forge-install-lock");
  fs.mkdirSync(path, { mode: 0o700 });
  cleanup.push(() => fs.rmdirSync(path));
}
function temp(directory, name) {
  const path = fs.mkdtempSync(join(directory, name));
  cleanup.push(() => fs.rmSync(path, { recursive: true, force: true }));
  return path;
}

// Content fingerprints make reinstall/uninstall conditional on the complete owned tree.
function inventory(root, skipMarker = false) {
  requireThat(status(root)?.isDirectory(), `Invalid release directory: ${root}`);
  const result = Object.create(null);
  function visit(relative) {
    for (const name of fs.readdirSync(join(root, relative)).sort()) {
      if (skipMarker && !relative && name === marker) continue;
      const path = relative ? `${relative}/${name}` : name;
      const absolute = join(root, path);
      const node = status(absolute);
      requireThat(node.isDirectory() || (node.isFile() && node.nlink === 1), `Unexpected file type: ${absolute}`);
      result[path] = node.isDirectory() ? "directory" : `file:${node.mode & 0o777}:${hash(fs.readFileSync(absolute))}`;
      if (node.isDirectory()) visit(path);
    }
  }
  visit("");
  return result;
}
function equalInventory(a, b) {
  return Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every(path => Object.hasOwn(b, path) && a[path] === b[path]);
}
function ownedRelease(path) {
  const recordPath = join(path, marker);
  requireThat(status(path)?.isDirectory() && status(recordPath)?.isFile(), `Unmanaged release: ${path}`);
  requireThat(status(recordPath).nlink === 1, `Unexpected installation record: ${recordPath}`);
  const record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  requireThat(record.format === 1 && record.tag === basename(path) &&
    /^[a-f0-9]{64}$/.test(record.sha256) && record.files &&
    equalInventory(inventory(path, true), record.files), `Release contents differ from installation record: ${path}`);
  return record;
}
function linkValue(path) {
  const node = status(path);
  requireThat(!node || node.isSymbolicLink(), `Unmanaged existing entry: ${path}`);
  return node ? fs.readlinkSync(path) : undefined;
}
function replaceLink(path, target, oldValue) {
  const staging = temp(dirname(path), ".forge-link-");
  const candidate = join(staging, "link");
  fs.symlinkSync(target, candidate);
  requireThat(linkValue(path) === oldValue, `Entry changed during installation: ${path}`);
  fs.renameSync(candidate, path);
  rollback.push(() => {
    if (linkValue(path) !== target) throw new Error(`Entry changed during rollback: ${path}`);
    if (oldValue === undefined) fs.unlinkSync(path);
    else {
      fs.symlinkSync(oldValue, candidate);
      fs.renameSync(candidate, path);
    }
  });
}

// Only POSIX ustar regular files and directories from the release allowlist are accepted.
function inspectTar(bytes, tag) {
  const root = `forge-kit-${tag}`;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const members = new Map();
  const field = (header, start, size) => {
    const data = header.subarray(start, start + size);
    const end = data.indexOf(0);
    if (end < 0) return decoder.decode(data);
    requireThat(data.subarray(end).every(byte => byte === 0), "Invalid tar field padding");
    return decoder.decode(data.subarray(0, end));
  };
  const number = (header, start, size) => {
    const value = decoder.decode(header.subarray(start, start + size)).replace(/[\0 ]+$/, "").trimStart();
    requireThat(/^[0-7]+$/.test(value), "Invalid tar number");
    const parsed = Number.parseInt(value, 8);
    requireThat(Number.isSafeInteger(parsed), "Tar number exceeds safe range");
    return parsed;
  };
  let offset = 0;
  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);
    if (header.every(byte => byte === 0)) break;
    requireThat(field(header, 257, 6) === "ustar" && field(header, 263, 2) === "00", "Expected POSIX ustar archive");
    const sum = header.reduce((total, byte, index) => total + (index >= 148 && index < 156 ? 32 : byte), 0);
    requireThat(sum === number(header, 148, 8), "Invalid tar header checksum");
    const type = header[156];
    const directory = type === 53;
    requireThat(directory || type === 48 || type === 0, "Unsupported tar member type");
    requireThat(!field(header, 157, 100), "Unexpected tar link target");
    const name = field(header, 0, 100);
    const parent = field(header, 345, 155);
    const fullPath = (parent ? `${parent}/${name}` : name).replace(directory ? /\/$/ : /$^/, "");
    requireThat(fullPath.split("/").every(part => part && part !== "." && part !== "..") &&
      !/[\\\u0000-\u001f\u007f]/.test(fullPath) &&
      (fullPath === root || fullPath.startsWith(root + "/")), `Invalid archive path: ${fullPath}`);
    const path = fullPath === root ? "" : fullPath.slice(root.length + 1);
    requireThat(!path.split("/").some(part => ["src", "tests", "node_modules", ".git", ".workbench"].includes(part)),
      `Forbidden archive member: ${path}`);
    const exactFiles = ["bin/forge", "kit.toml", "LICENSE", "README.md", "README.zh-CN.md", "dist/cli.js", "dist/ui-server.js"];
    const exactDirectories = ["", "bin", "dist"];
    const subtree = /^(core|templates|dist\/ui|dist\/docs)(\/|$)/.test(path);
    requireThat(subtree || (directory ? exactDirectories.includes(path) : exactFiles.includes(path)), `Unexpected archive path: ${path}`);
    requireThat(!members.has(path), `Duplicate archive member: ${path}`);
    const size = number(header, 124, 12);
    const mode = number(header, 100, 8);
    requireThat((mode & ~0o777) === 0 && (!directory || size === 0), `Invalid archive member metadata: ${path}`);
    requireThat(offset + 512 + size <= bytes.length, "Truncated tar member");
    members.set(path, directory ? "directory" : `file:${mode}:${hash(bytes.subarray(offset + 512, offset + 512 + size))}`);
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  requireThat(bytes.length - offset >= 1024 && bytes.length % 512 === 0 &&
    bytes.subarray(offset).every(byte => byte === 0), "Invalid tar end marker");
  requireThat(members.get("") === "directory", "Archive is missing its version root");
  members.delete("");
  for (const path of members.keys()) {
    if (path.includes("/")) requireThat(members.get(path.slice(0, path.lastIndexOf("/"))) === "directory", `Missing archive parent: ${path}`);
  }
  return Object.fromEntries(members);
}

function validateRelease(root, tag) {
  function file(path) {
    const absolute = join(root, path);
    requireThat(status(absolute)?.isFile() && status(absolute).size > 0, `Missing release file: ${path}`);
    return absolute;
  }
  const kit = Bun.TOML.parse(fs.readFileSync(file("kit.toml"), "utf8"));
  requireThat(kit.kit?.name === "forge-kit" && kit.kit.version === tag.slice(1), "Release manifest version mismatch");
  requireThat((status(file("bin/forge")).mode & 0o111) !== 0, "Forge entry is not executable");
  for (const path of ["LICENSE", "README.md", "README.zh-CN.md", "dist/cli.js",
    "dist/ui-server.js", "dist/ui/index.html", "dist/ui/app.js", "dist/ui/app.css",
    "dist/docs/index.html", "core/AGENTS.md", "templates/AGENTS.local.md",
    "templates/environments.example.json", "templates/models.toml", "templates/one-off-scripts-README.md",
    "templates/ship-policy.yaml", "templates/workbench.yaml"]) file(path);
  for (const path of [...kit.managed.rendered_files, ...kit.managed.copied_files,
    ...kit.managed.agent_files.map(name => `.codex/agents/${name}`)]) {
    requireThat(typeof path === "string" && path.split("/").every(part => part && part !== "." && part !== "..") &&
      !path.includes("\\"), "Invalid managed manifest path");
    file(`core/${path}`);
  }
  // Mirror CORE_SKILLS in src/assets/skills.ts for the standalone installer.
  for (const id of ["ready", "apply", "grill", "feature", "bugfix", "subtask",
    "triage", "review", "verify", "pr-triage", "ship"]) {
    file(`core/.agents/skills/${id}/SKILL.md`);
  }
  const manifest = JSON.parse(fs.readFileSync(file("dist/docs/.docs-output.json"), "utf8"));
  const actual = inventory(join(root, "dist/docs"));
  delete actual[".docs-output.json"];
  requireThat(manifest.version === 1 && Array.isArray(manifest.entries) &&
    Object.keys(actual).length === manifest.entries.length, "Invalid Book manifest");
  const declared = new Set();
  for (const entry of manifest.entries) {
    requireThat(!declared.has(entry.path) && Object.hasOwn(actual, entry.path) &&
      (entry.type === "directory" ? actual[entry.path] === "directory" :
        entry.type === "file" && actual[entry.path].startsWith("file:")), "Book manifest does not match contents");
    declared.add(entry.path);
  }
}

async function probe(entry, tag) {
  const reported = await command([entry, "--version"]);
  requireThat(reported === tag.slice(1), `Forge version mismatch: expected ${tag.slice(1)}, got ${reported}`);
}

async function main() {
  const bunVersion = Bun.version.split(".").map(Number);
  requireThat(bunVersion[0] > 1 || (bunVersion[0] === 1 &&
    (bunVersion[1] > 4 || (bunVersion[1] === 4 && bunVersion[2] >= 4))),
    "Bun >= 1.4.4 is required. See https://bun.sh/docs/installation.");
  const prefix = directoryPath(prefixArg);
  const dataPrefix = join(process.env.XDG_DATA_HOME || join(process.env.HOME, ".local", "share"), "forge-kit");
  const privatePrefix = resolve(prefixArg) === resolve(dataPrefix);
  const binDir = directoryPath(binArg);
  const releases = directoryPath(join(prefix, "releases"));
  const current = join(prefix, "current");
  const entry = join(binDir, "forge");
  const expectedEntry = join(current, "bin/forge");
  requireThat(binDir !== releases && !binDir.startsWith(releases + "/") &&
    binDir !== current && !binDir.startsWith(current + "/"), "Bin directory overlaps the managed releases");
  const uninstall = uninstallArg === "true";
  requireThat(!uninstall || (!localArchive && !checksumArg), "--uninstall cannot be combined with archive options");
  const oldCurrent = linkValue(current);
  const oldEntry = linkValue(entry);
  if (oldCurrent !== undefined) {
    requireThat(/^releases\/v\d+\.\d+\.\d+$/.test(oldCurrent), `Unmanaged current link: ${current}`);
    ownedRelease(join(prefix, oldCurrent));
  }
  requireThat(oldEntry === undefined || (oldEntry === expectedEntry && oldCurrent !== undefined), `Unmanaged forge entry: ${entry}`);

  if (!uninstall) {
    fs.mkdirSync(prefix, { recursive: true, ...(privatePrefix && { mode: 0o700 }) });
    if (privatePrefix) restrictPrivatePrefix(prefix);
    fs.mkdirSync(binDir, { recursive: true });
  }
  for (const directory of new Set([prefix, binDir])) if (status(directory)) lock(directory);
  requireThat(linkValue(current) === oldCurrent && linkValue(entry) === oldEntry, "Installation links changed");

  if (uninstall) {
    const managed = [];
    if (status(releases)) {
      for (const name of fs.readdirSync(releases)) {
        const path = join(releases, name);
        if (releasePattern.test(name) && status(path)?.isDirectory() && status(join(path, marker))) {
          ownedRelease(path);
          managed.push(path);
        }
      }
    }
    if (oldEntry !== undefined) fs.unlinkSync(entry);
    if (oldCurrent !== undefined) fs.unlinkSync(current);
    for (const path of managed) fs.rmSync(path, { recursive: true });
    console.log("Forge Kit uninstalled.");
    return;
  }

  let tag = requested ? normalizeVersion(requested) : "";
  const work = temp(tmpdir(), "forge-download-");
  const input = join(work, "archive.tar.gz");
  const checksum = join(work, "checksum");
  let asset;
  if (localArchive) {
    const match = /^forge-kit-(v\d+\.\d+\.\d+)-darwin\.tar\.gz$/.exec(basename(localArchive));
    requireThat(match && (!tag || tag === match[1]), "Archive filename does not match the requested release version");
    tag = match[1];
    asset = basename(localArchive);
    fs.copyFileSync(localArchive, input);
    fs.copyFileSync(checksumArg || localArchive + ".sha256", checksum);
  } else {
    if (!tag) {
      const latest = JSON.parse(await command(["curl", "-fsSL", `https://api.github.com/repos/${repo}/releases/latest`]));
      requireThat(typeof latest.tag_name === "string" && releasePattern.test(latest.tag_name), "Invalid latest release tag");
      tag = latest.tag_name;
    }
    asset = `forge-kit-${tag}-darwin.tar.gz`;
    const url = `https://github.com/${repo}/releases/download/${tag}/${asset}`;
    await command(["curl", "-fsSL", "-o", input, url]);
    if (checksumArg) fs.copyFileSync(checksumArg, checksum);
    else await command(["curl", "-fsSL", "-o", checksum, url + ".sha256"]);
  }
  const line = fs.readFileSync(checksum, "utf8").trim();
  const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([^\r\n]+))?$/.exec(line);
  requireThat(match && (!match[2] || match[2] === asset), "Invalid or ambiguous SHA-256 checksum");
  const digest = (await command(["shasum", "-a", "256", input])).split(/\s+/)[0];
  requireThat(digest === match[1].toLowerCase(), "SHA-256 checksum mismatch");

  const tar = Bun.gunzipSync(fs.readFileSync(input));
  const members = inspectTar(tar, tag);
  fs.mkdirSync(releases, { recursive: true });
  const target = join(releases, tag);
  const existing = status(target) ? ownedRelease(target) : undefined;
  requireThat(!existing || (existing.sha256 === digest && equalInventory(existing.files, members)),
    `Installed version conflicts with archive: ${target}`);
  const staged = temp(prefix, ".forge-stage-");
  const extracted = join(staged, `forge-kit-${tag}`);
  const verifiedTar = join(work, "archive.tar");
  fs.writeFileSync(verifiedTar, tar);
  await command(["tar", "-xf", verifiedTar, "-C", staged,
    "--no-xattrs", "--no-acls", "--no-mac-metadata", "--no-same-owner", "-p"]);
  requireThat(equalInventory(inventory(extracted), members), "Extracted release differs from verified archive");
  validateRelease(extracted, tag);
  await probe(join(extracted, "bin/forge"), tag);

  if (!existing) {
    fs.writeFileSync(join(extracted, marker), JSON.stringify({ format: 1, tag, sha256: digest, files: members }), { flag: "wx", mode: 0o600 });
    requireThat(!status(target), `Release directory already exists: ${target}`);
    fs.renameSync(extracted, target);
    rollback.push(() => {
      ownedRelease(target);
      fs.rmSync(target, { recursive: true });
    });
  }
  replaceLink(current, `releases/${tag}`, oldCurrent);
  replaceLink(entry, expectedEntry, oldEntry);
  await probe(entry, tag);
  rollback.length = 0;
  console.log(`Installed Forge Kit ${tag} at ${target}`);
  console.log(`Ensure ${binDir} is on your PATH. Forge entry: ${entry}`);
}

try {
  await main();
} catch (error) {
  console.error(`Install failed: ${error.message}`);
  process.exitCode = 1;
  for (const action of rollback.reverse()) {
    try { action(); } catch (failure) { console.error(`Rollback failed: ${failure.message}`); }
  }
} finally {
  for (const action of cleanup.reverse()) {
    try { action(); } catch (failure) { console.error(`Cleanup failed: ${failure.message}`); process.exitCode = 1; }
  }
}
TS
