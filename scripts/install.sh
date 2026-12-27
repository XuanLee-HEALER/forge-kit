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
  --install-codex-skill  Install the global $forge-kit Skill without asking
  --skip-codex-skill     Skip the global Skill without asking; preserve it during uninstall
  --uninstall          Remove this installation's managed files and unmodified global Skill
  --help               Show this help

By default, ask on an interactive terminal after portable installation.
CI and non-interactive installations skip the optional Skill.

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
skill_choice=""
die() { printf 'Install failed: %s\n' "$*" >&2; exit 1; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --help|-h) usage; exit 0 ;;
    --uninstall) uninstall=true; shift ;;
    --install-codex-skill|--skip-codex-skill)
      [[ -z "$skill_choice" || "$skill_choice" == "$1" ]] || die "Conflicting --install-codex-skill and --skip-codex-skill"
      skill_choice="$1"; shift ;;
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
exec bun - "$version" "$prefix" "$bin_dir" "$archive" "$checksum" "$uninstall" "$skill_choice" <<'TS'
import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";

const [requested, prefixArg, binArg, localArchive, checksumArg, uninstallArg, skillChoice] = process.argv.slice(2);
const releasePattern = /^v\d+\.\d+\.\d+$/;
const marker = ".forge-install.json";
const skillAsset = "global-skills/forge-kit/SKILL.md";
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
    const exactFiles = ["bin/forge", "kit.toml", "LICENSE", "README.md", "README.zh-CN.md", "dist/cli.js", "dist/ui-server.js", skillAsset];
    const exactDirectories = ["", "bin", "dist", "global-skills", "global-skills/forge-kit"];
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

function validateSkillMetadata(bytes) {
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const match = /^---\r?\nname: forge-kit\r?\ndescription: ("[^\r\n]+")\r?\n---\r?\n([\s\S]+)$/.exec(content);
  requireThat(match && JSON.parse(match[1]).trim() && match[2].trim(), "Invalid global Skill metadata or body");
}
function requiresSkill(tag) {
  const [major, minor, patch] = tag.slice(1).split(".").map(BigInt);
  return major > 0n || minor > 13n || (minor === 13n && patch >= 17n);
}

function validateRelease(root, tag) {
  function file(path) {
    const absolute = join(root, path);
    requireThat(status(absolute)?.isFile() && status(absolute).size > 0, `Missing release file: ${path}`);
    return absolute;
  }
  if (requiresSkill(tag) || status(join(root, skillAsset))) {
    validateSkillMetadata(fs.readFileSync(file(skillAsset)));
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

// A separate control terminal keeps curl | bash and automated installs independent of stdin.
async function wantsSkill() {
  if (skillChoice === "--install-codex-skill") return true;
  if (skillChoice === "--skip-codex-skill") return false;
  const ci = ["CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "BUILD_NUMBER", "TF_BUILD",
    "RUN_ID", "GITLAB_CI", "JENKINS_URL", "BUILDKITE", "CIRCLECI", "TRAVIS"];
  if (!ci.some(name => process.env[name])) {
    let fd;
    let terminal;
    try {
      // Nonblocking reads yield to the installer's signal handlers while waiting for input.
      fd = fs.openSync("/dev/tty", fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK);
      const { dlopen } = await import("bun:ffi");
      terminal = dlopen("/usr/lib/libSystem.B.dylib", {
        isatty: { args: ["i32"], returns: "i32" },
        tcgetpgrp: { args: ["i32"], returns: "i32" },
        getpgrp: { args: [], returns: "i32" },
      });
      const { isatty, tcgetpgrp, getpgrp } = terminal.symbols;
      if (isatty(fd) && tcgetpgrp(fd) === getpgrp()) {
        checkSignal();
        fs.writeSync(fd, "Install the global Codex $forge-kit Skill? [y/N] ");
        let answer = "";
        const byte = Buffer.alloc(1);
        while (tcgetpgrp(fd) === getpgrp()) {
          checkSignal();
          try {
            if (fs.readSync(fd, byte, 0, 1, null) !== 1) break;
          } catch (error) {
            if (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK") throw error;
            await Bun.sleep(50);
            continue;
          }
          if (byte[0] === 10) return /^y(es)?$/i.test(answer.trim());
          answer += String.fromCharCode(byte[0]);
        }
      }
    } catch {
      checkSignal();
      // An unavailable or unreadable terminal is a safe skip.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
      terminal?.close();
    }
  }
  checkSignal();
  console.log("Skipping optional Codex Skill. Use --install-codex-skill to install it explicitly.");
  return false;
}

async function probeCodex() {
  const codex = Bun.which("codex");
  requireThat(codex, "Codex executable not found on PATH");
  checkSignal();
  let timer;
  let reader;
  try {
    child = Bun.spawn([codex, "--version"], { stdout: "pipe", stderr: "ignore" });
    reader = child.stdout.getReader();
    const versionOutput = async () => {
      let output = "";
      const decoder = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return output + decoder.decode();
        output += decoder.decode(value, { stream: true });
        requireThat(output.length <= 8192, "Codex --version returned excessive output");
      }
    };
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("Codex --version timed out"));
      }, 10000);
    });
    const [output, code] = await Promise.race([
      Promise.all([versionOutput(), child.exited]), deadline,
    ]);
    checkSignal();
    requireThat(code === 0, `Codex --version failed (exit ${code})`);
    requireThat(/^(?:(?:codex(?:-cli)?)\s+)?v?(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(output.trim()),
      "Codex --version returned no valid version");
  } finally {
    clearTimeout(timer);
    if (child && child.exitCode === null) child.kill("SIGKILL");
    if (reader) await reader.cancel().catch(() => {});
    child = undefined;
  }
}

const skillName = "forge-kit";
const skillRecord = ".forge-skill-install.json";
const skillProduct = "forge-kit/global-codex-skill";
const skillMode = 0o644;
const recordMode = 0o600;
const noFollowDirectory = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
const noFollowFile = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const uid = process.getuid();
function sameNode(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}
function skillStat(path) {
  return fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
}
function fdStat(fd) {
  return fs.fstatSync(fd, { bigint: true });
}
function fileMode(node) {
  return Number(node.mode & 0o7777n);
}
class UnmanagedSkill extends Error {}
function owned(condition, path) {
  if (!condition) throw new UnmanagedSkill(`Unmanaged or modified Codex Skill: ${path}`);
}

// Use held Darwin directory descriptors for entry creation, exclusive moves and swaps.
async function withSkillDirectories(root, create, protectedPaths, action) {
  const { dlopen, read } = await import("bun:ffi");
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    __error: { args: [], returns: "ptr" },
    pathconf: { args: ["ptr", "i32"], returns: "i64" },
    openat: { args: ["i32", "ptr", "i32", "i32", "i32", "i32", "i32", "i32", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    renameatx_np: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  const ops = library.symbols;
  const errorAddress = ops.__error();
  const errno = () => read.i32(errorAddress);
  const component = name => Buffer.from(name + "\0");
  const pinned = [];
  let protectedDirectories;
  const fail = (verb, path) => { throw new Error(`Cannot ${verb} ${path} (errno ${errno()})`); };
  const check = () => {
    for (const dir of pinned) {
      const node = fdStat(dir.fd);
      requireThat(sameNode(skillStat(dir.path), node), `Codex directory changed: ${dir.path}`);
      requireThat(!protectedDirectories.some(protectedNode => sameNode(node, protectedNode)),
        `Codex Skill path overlaps protected directory: ${dir.path}`);
    }
  };
  const at = (parent, name, flags, mode = 0) => {
    const fd = ops.openat(parent.fd, component(name), flags, mode, 0, 0, 0, 0, mode);
    if (fd >= 0) return fd;
    if (errno() === 2) return undefined;
    fail("open", join(parent.path, name));
  };
  const openDirectory = (parent, name, missing = false) => {
    check();
    const path = join(parent.path, name);
    let fd = at(parent, name, noFollowDirectory);
    if (fd === undefined && missing) {
      if (ops.mkdirat(parent.fd, component(name), 0o700) !== 0 && errno() !== 17) fail("create", path);
      fd = at(parent, name, noFollowDirectory);
    }
    if (fd === undefined) return undefined;
    const dir = { path, fd };
    if (!sameNode(skillStat(path), fdStat(fd))) {
      fs.closeSync(fd);
      throw new Error(`Codex directory changed: ${path}`);
    }
    return dir;
  };
  const mkdir = (parent, name) => {
    check();
    if (ops.mkdirat(parent.fd, component(name), 0o700) !== 0) fail("create", join(parent.path, name));
    return openDirectory(parent, name);
  };
  const remove = (parent, name, node, directory = false, complete = false) => {
    check();
    const path = join(parent.path, name);
    const actual = skillStat(path);
    requireThat(sameNode(skillStat(parent.path), fdStat(parent.fd)) && sameNode(actual, node) &&
      (!complete || (actual.ctimeNs === node.ctimeNs && actual.mtimeNs === node.mtimeNs &&
        actual.mode === node.mode && actual.uid === node.uid && actual.nlink === node.nlink && actual.size === node.size)),
      `Codex entry changed: ${path}`);
    if (ops.unlinkat(parent.fd, component(name), directory ? 0x80 : 0) !== 0) fail("remove", path);
  };
  const move = (from, to, name, flag) => {
    check();
    requireThat(sameNode(skillStat(from.path), fdStat(from.fd)) && sameNode(skillStat(to.path), fdStat(to.fd)),
      "Codex publication directory changed");
    if (ops.renameatx_np(from.fd, component(name), to.fd, component(name), flag) !== 0)
      fail("publish or move Codex Skill", join(to.path, name));
  };
  try {
    protectedDirectories = checkSkillOverlap(root, protectedPaths, path => {
      // Darwin _PC_CASE_SENSITIVE, queried without creating probe entries.
      const value = ops.pathconf(component(path), 11);
      requireThat(value === 0n || value === 1n, `Cannot determine directory case sensitivity: ${path}`);
      return value === 1n;
    });
    if (!protectedDirectories) return;
    pinned.push({ path: "/", fd: fs.openSync("/", noFollowDirectory) });
    for (const name of root.split("/").filter(Boolean)) {
      const dir = openDirectory(pinned.at(-1), name, create);
      if (!dir) return;
      pinned.push(dir);
    }
    const codex = pinned.at(-1);
    const skills = openDirectory(codex, "skills", create);
    if (!skills) return;
    pinned.push(skills);
    check();
    action({ codex, skills, check, at, openDirectory, mkdir, remove, move });
  } finally {
    for (const dir of pinned.reverse()) fs.closeSync(dir.fd);
    library.close();
  }
}

// Bind the complete two-file record to its directory and file identities before trusting it.
function ownedSkill(ops, parent) {
  ops.check();
  const path = join(parent.path, skillName);
  const node = skillStat(path);
  if (!node) return;
  owned(node.isDirectory() && node.uid === BigInt(uid), path);
  const dir = ops.openDirectory(parent, skillName);
  owned(dir, path);
  try {
    owned(sameNode(node, fdStat(dir.fd)) &&
      fs.readdirSync(path).sort().join("\0") === [skillRecord, "SKILL.md"].join("\0"), path);
    const files = {};
    for (const [name, mode] of [["SKILL.md", skillMode], [skillRecord, recordMode]]) {
      const file = join(path, name);
      const named = skillStat(file);
      owned(named?.isFile() && named.nlink === 1n && named.uid === BigInt(uid) && fileMode(named) === mode, path);
      const fd = ops.at(dir, name, noFollowFile);
      owned(fd !== undefined, path);
      try {
        const opened = fdStat(fd);
        owned(sameNode(named, opened), path);
        const bytes = fs.readFileSync(fd);
        const after = fdStat(fd);
        owned(sameNode(after, skillStat(file)) && after.nlink === 1n && after.uid === BigInt(uid) &&
          fileMode(after) === mode && opened.mtimeNs === after.mtimeNs &&
          opened.ctimeNs === after.ctimeNs && opened.size === after.size, path);
        files[name] = { node: after, bytes };
      } finally {
        fs.closeSync(fd);
      }
    }
    let record;
    try {
      record = JSON.parse(files[skillRecord].bytes.toString("utf8"));
      validateSkillMetadata(files["SKILL.md"].bytes);
    } catch {
      throw new UnmanagedSkill(`Invalid Codex Skill ownership record: ${path}`);
    }
    owned(record && Object.keys(record).sort().join(",") === "format,mode,product,sha256,tag" &&
      record.format === 1 && record.product === skillProduct && releasePattern.test(record.tag) &&
      typeof record.tag === "string" && record.mode === skillMode &&
      record.sha256 === hash(files["SKILL.md"].bytes), path);
    owned(sameNode(skillStat(path), node) &&
      fs.readdirSync(path).sort().join("\0") === [skillRecord, "SKILL.md"].join("\0"), path);
    return { node, files, record };
  } finally {
    fs.closeSync(dir.fd);
  }
}

function sameSkill(a, b) {
  return !!a && !!b && sameNode(a.node, b.node) &&
    ["SKILL.md", skillRecord].every(name => sameNode(a.files[name].node, b.files[name].node) &&
      a.files[name].bytes.equals(b.files[name].bytes) &&
      a.files[name].node.mtimeNs === b.files[name].node.mtimeNs &&
      a.files[name].node.ctimeNs === b.files[name].node.ctimeNs);
}

function removeSkill(ops, parent, expected) {
  const actual = ownedSkill(ops, parent);
  requireThat(sameSkill(actual, expected), `Detached Codex Skill changed: ${join(parent.path, skillName)}`);
  const dir = ops.openDirectory(parent, skillName);
  try {
    requireThat(sameNode(fdStat(dir.fd), expected.node), `Detached Codex Skill changed: ${dir.path}`);
    for (const name of ["SKILL.md", skillRecord]) ops.remove(dir, name, expected.files[name].node, false, true);
    ops.remove(parent, skillName, expected.node, true);
  } finally {
    fs.closeSync(dir.fd);
  }
}

// Stage outside discovery, move whole directories, and preserve any unexpected detached contents.
function manageSkill(ops, bytes, tag) {
  const { codex, skills } = ops;
  const target = join(skills.path, skillName);
  const uninstall = bytes === undefined;
  const lockName = ".forge-skill-install-lock";
  const lock = ops.mkdir(skills, lockName);
  const lockNode = fdStat(lock.fd);
  try {
    let previous;
    try {
      previous = ownedSkill(ops, skills);
    } catch (error) {
      if (uninstall && error instanceof UnmanagedSkill) {
        console.log(`Keeping ${target}: ${error.message}`);
        return;
      }
      throw error;
    }
    if (uninstall && !previous) return;
    const record = uninstall ? undefined : {
      format: 1, product: skillProduct, tag, sha256: hash(bytes), mode: skillMode,
    };
    if (previous && record && previous.record.tag === tag && previous.record.sha256 === record.sha256) return;
    const stageName = `.forge-skill-stage-${randomUUID()}`;
    const stage = ops.mkdir(codex, stageName);
    const stageNode = fdStat(stage.fd);
    let candidate;
    try {
      if (!uninstall) {
        const dir = ops.mkdir(stage, skillName);
        const created = [];
        try {
          for (const [name, value, mode] of [["SKILL.md", bytes, skillMode], [skillRecord, JSON.stringify(record), recordMode]]) {
            const fd = ops.at(dir, name, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, mode);
            try {
              created.push([name, fdStat(fd)]);
              fs.writeFileSync(fd, value);
              fs.fchmodSync(fd, mode);
            } finally {
              fs.closeSync(fd);
            }
          }
          candidate = ownedSkill(ops, stage);
        } catch (error) {
          for (const [name, node] of created.reverse()) ops.remove(dir, name, node);
          ops.remove(stage, skillName, fdStat(dir.fd), true);
          throw error;
        } finally {
          fs.closeSync(dir.fd);
        }
      }
      checkSignal();
      const current = ownedSkill(ops, skills);
      requireThat(previous ? sameSkill(previous, current) : !current, `Codex Skill changed: ${target}`);
      if (uninstall) ops.move(skills, stage, skillName, 0x4);
      else ops.move(stage, skills, skillName, previous ? 0x2 : 0x4);
      if (previous) {
        try {
          requireThat(sameSkill(ownedSkill(ops, stage), previous), "Detached Codex Skill changed");
        } catch (error) {
          // Restore only if the public name is still the expected new tree (or absent after uninstall).
          const actual = ownedSkill(ops, skills);
          requireThat(uninstall ? !actual : sameSkill(actual, candidate),
            `Cannot restore changed Codex Skill; retained at ${join(stage.path, skillName)}`);
          ops.move(stage, skills, skillName, uninstall ? 0x4 : 0x2);
          throw error;
        }
        removeSkill(ops, stage, previous);
      }
      if (uninstall) console.log(`Removed managed Codex Skill at ${target}`);
      checkSignal();
    } finally {
      try {
        const remaining = skillStat(join(stage.path, skillName));
        if (remaining) {
          const actual = ownedSkill(ops, stage);
          if (candidate && sameSkill(actual, candidate)) removeSkill(ops, stage, candidate);
          else throw new Error("Unexpected detached contents");
        }
        ops.remove(codex, stageName, stageNode, true);
      } catch (error) {
        throw new Error(`Codex Skill staging retained at ${stage.path}: ${error.message}`);
      } finally {
        fs.closeSync(stage.fd);
      }
    }
  } finally {
    try { ops.remove(skills, lockName, lockNode, true); }
    finally { fs.closeSync(lock.fd); }
  }
}

// Canonicalize existing components and normalize absent tails using the enclosing volume.
function physicalSkillPath(path, caseSensitive, links = 0) {
  try {
    const physical = fs.realpathSync(path);
    return { path: physical, existing: physical };
  } catch (error) {
    if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    // A dangling discovery-root link may become valid when Codex ancestors are created.
    if (error.code === "ENOENT" && skillStat(path)?.isSymbolicLink()) {
      requireThat(links < 40, `Too many directory symlinks: ${path}`);
      return physicalSkillPath(resolve(dirname(path), fs.readlinkSync(path)), caseSensitive, links + 1);
    }
    const parent = physicalSkillPath(dirname(path), caseSensitive, links);
    const name = caseSensitive(parent.existing) ? basename(path) : basename(path).toLowerCase();
    return { path: join(parent.path, name), existing: parent.existing };
  }
}

// Reject conflicts before opening or creating any Codex ancestor, then pin existing protected identities.
function checkSkillOverlap(root, { paths, uninstall }, caseSensitive) {
  const target = join(root, "skills", skillName);
  const contains = (parent, child) => child === parent || child.startsWith(parent + "/");
  const overlaps = (protectedPath, codex, skill) => contains(protectedPath, codex) ||
    contains(protectedPath, skill) || contains(skill, protectedPath);
  const physical = path => physicalSkillPath(path, caseSensitive).path;
  const physicalRoot = physical(root);
  const physicalSkills = physical(join(root, "skills"));
  // Never resolve a user-supplied link at the target itself.
  const physicalTarget = skillStat(target)?.isDirectory()
    ? physical(target) : join(physicalSkills, skillName);
  const discovery = join(process.env.HOME, ".agents", "skills");
  const protectedPaths = [...paths, discovery];
  const physicalPaths = protectedPaths.map(physical);
  const conflict = protectedPaths.findIndex((path, index) => overlaps(path, root, target) ||
    overlaps(physicalPaths[index], physicalRoot, physicalTarget));
  if (conflict !== -1) {
    const scope = conflict === paths.length ? "the other Codex discovery root" : "portable installation";
    const message = `Codex Skill path overlaps ${scope}: ${target}`;
    if (uninstall) {
      console.log(`Keeping Codex Skill: ${message}`);
      return;
    }
    throw new Error(message);
  }
  return physicalPaths.flatMap(path => {
    try {
      const node = skillStat(path);
      return node?.isDirectory() ? [node] : [];
    } catch (error) {
      if (error.code !== "ENOTDIR") throw error;
      return [];
    }
  });
}

async function globalSkill(paths, bytes, tag) {
  const rootArg = process.env.CODEX_HOME || join(process.env.HOME, ".codex");
  let root;
  try {
    root = directoryPath(rootArg);
    directoryPath(join(root, "skills"));
  } catch (error) {
    if (bytes === undefined && !error.code) {
      console.log(`Keeping Codex Skill: ${error.message}`);
      return;
    }
    throw error;
  }
  const target = join(root, "skills", skillName);
  await withSkillDirectories(root, bytes !== undefined, { paths, uninstall: bytes === undefined },
    ops => manageSkill(ops, bytes, tag));
  if (bytes !== undefined) console.log(`Installed Codex Skill at ${join(target, "SKILL.md")}. Invoke $forge-kit in Codex.`);
}

async function optionalSkill(target, tag, members, paths) {
  if (skillChoice === "--skip-codex-skill") return;
  try {
    if (!members[skillAsset]) {
      requireThat(skillChoice !== "--install-codex-skill", `Release ${tag} has no global Codex Skill asset`);
      console.log(`Release ${tag} has no global Codex Skill asset; skipping.`);
      return;
    }
    if (!await wantsSkill()) return;
    await probeCodex();
    const path = join(target, skillAsset);
    const node = status(path);
    requireThat(node?.isFile() && node.nlink === 1, "Verified Codex Skill asset changed");
    const bytes = fs.readFileSync(path);
    requireThat(members[skillAsset] === `file:${node.mode & 0o777}:${hash(bytes)}`, "Verified Codex Skill asset changed");
    validateSkillMetadata(bytes);
    await globalSkill(paths, bytes, tag);
  } catch (error) {
    throw new Error(`Portable installation completed; Codex Skill installation failed: ${error.message}. Retry with --install-codex-skill`);
  }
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
    if (skillChoice !== "--skip-codex-skill") {
      await globalSkill([releases, current, entry], undefined);
    }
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
  await optionalSkill(target, tag, members, [releases, current, entry]);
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
