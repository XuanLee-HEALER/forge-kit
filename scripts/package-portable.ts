import {
  chmodSync,
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { CORE_SKILLS, skillDocument } from "../src/assets/skills";
import { docsManifestName, inspectDocsOutput } from "./build-docs";
import { checkVersion } from "./check-version";

type EntryType = "file" | "directory";
type Entries = Map<string, EntryType>;

const forbidden = new Set(["src", "tests", "node_modules", ".git", ".workbench"]);
const fixedTime = new Date("2000-01-01T00:00:00Z");
const globalSkill = "global-skills/forge-kit/SKILL.md";
const uiFiles = ["index.html", "app.js", "app.css"];
const templates = [
  "AGENTS.local.md",
  "environments.example.json",
  "models.toml",
  "one-off-scripts-README.md",
  "ship-policy.yaml",
  "workbench.yaml",
];

function fail(path: string): never {
  throw new Error("Unexpected or missing portable input: " + path);
}

/** Use only regular files and directories with unambiguous POSIX relative paths. */
function add(entries: Entries, path: string, type: EntryType): void {
  const parts = path.split("/");
  if (
    /[\\:\x00-\x1f\x7f]/.test(path) ||
    parts.some((part) => !part || part === "." || part === ".." || forbidden.has(part))
  )
    fail(path);
  if (entries.has(path) && entries.get(path) !== type) fail(path);
  entries.set(path, type);
  for (let i = 1; i < parts.length; i++) {
    const parent = parts.slice(0, i).join("/");
    if (entries.get(parent) === "file") fail(parent);
    entries.set(parent, "directory");
  }
}

/** Verify mandatory managed resources even if a required file is removed from the Git index. */
function assertRequiredAssets(root: string, entries: Entries): void {
  const kit = Bun.TOML.parse(readFileSync(join(root, "kit.toml"), "utf8")) as {
    managed: { rendered_files: string[]; copied_files: string[]; agent_files: string[] };
  };
  for (const path of [
    ...kit.managed.rendered_files.map((file) => "core/" + file),
    ...kit.managed.copied_files.map((file) => "core/" + file),
    ...kit.managed.agent_files.map((file) => "core/.codex/agents/" + file),
    ...CORE_SKILLS.map((id) => "core/" + skillDocument(id)),
    ...templates.map((file) => "templates/" + file),
    globalSkill,
  ]) {
    if (entries.get(path) !== "file" || !lstatSync(join(root, path)).size) fail(path);
  }
}

/** The standalone installer validates this same restricted frontmatter and nonempty body. */
function assertGlobalSkill(root: string): void {
  const path = join(root, globalSkill);
  if (lstatSync(path).nlink !== 1) fail(globalSkill);
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    const match = /^---\r?\nname: forge-kit\r?\ndescription: ("[^\r\n]+")\r?\n---\r?\n([\s\S]+)$/.exec(
      content,
    );
    if (match) {
      const description: unknown = JSON.parse(match[1]);
      if (typeof description === "string" && description.trim() && match[2].trim()) return;
    }
  } catch {
    fail(globalSkill);
  }
  fail(globalSkill);
}

function assertTree(root: string, relative: string, expected: Entries): void {
  const type = expected.get(relative);
  const status = lstatSync(join(root, relative), { throwIfNoEntry: false });
  if (!(type === "directory" ? status?.isDirectory() : type === "file" && status?.isFile())) fail(relative);
  if (type === "directory") {
    const actual = readdirSync(join(root, relative));
    const children = [...expected.keys()].filter(
      (path) => path.startsWith(relative + "/") && !path.slice(relative.length + 1).includes("/"),
    );
    if (actual.length !== children.length) fail(relative);
    for (const name of actual) assertTree(root, relative + "/" + name, expected);
  }
}

function run(argv: string[], cwd: string): string {
  const result = Bun.spawnSync(argv, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, COPYFILE_DISABLE: "1", LC_ALL: "C", TZ: "UTC" },
  });
  if (result.exitCode !== 0) throw new Error(argv[0] + " failed: " + result.stderr.toString().trim());
  return result.stdout.toString();
}

/** Validate the tracked release assets and exact complete build tree before creating any archive. */
function inputEntries(root: string): Entries {
  const entries: Entries = new Map();
  const tracked = run(["git", "ls-files", "-z", "--", "core", "templates", "global-skills"], root)
    .split("\0")
    .filter(Boolean);
  for (const path of tracked) {
    if ((path === "global-skills" || path.startsWith("global-skills/")) && path !== globalSkill) fail(path);
    add(entries, path, "file");
  }
  for (const directory of ["core", "templates", "global-skills"]) assertTree(root, directory, entries);
  assertRequiredAssets(root, entries);
  assertGlobalSkill(root);

  const dist = join(root, "dist");
  const book = inspectDocsOutput(dist);
  if (!book) fail("dist/docs");
  const manifest = JSON.parse(readFileSync(join(dist, docsManifestName), "utf8")) as {
    entries: unknown[];
  };
  // inspectDocsOutput checks unexpected members; packaging additionally requires every owned entry.
  if (manifest.entries.length !== book.size) fail("dist/docs");
  for (const [path, type] of book) add(entries, "dist/docs/" + path, type);
  for (const file of [
    "bin/forge",
    "kit.toml",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "dist/cli.js",
    "dist/ui-server.js",
    "dist/" + docsManifestName,
    ...uiFiles.map((file) => "dist/ui/" + file),
  ]) {
    add(entries, file, "file");
    const status = lstatSync(join(root, file), { throwIfNoEntry: false });
    if (!status?.isFile() || status.size === 0) fail(file);
    if (file === "bin/forge" && !(status.mode & 0o111)) fail(file);
  }
  assertTree(root, "dist", entries);
  assertTree(root, "bin", entries);
  entries.delete("dist/" + docsManifestName);
  add(entries, "dist/docs/" + docsManifestName, "file");
  return entries;
}

/** Copy into a private tree with fixed modes and timestamps; directory mtimes are set last. */
function stage(root: string, destination: string, entries: Entries): string[] {
  const paths = [...entries.keys()].sort();
  mkdirSync(destination, { mode: 0o755 });
  for (const path of paths) {
    const target = join(destination, path);
    if (entries.get(path) === "directory") {
      mkdirSync(target, { mode: 0o755 });
    } else {
      const source = path === "dist/docs/" + docsManifestName ? "dist/" + docsManifestName : path;
      copyFileSync(join(root, source), target, constants.COPYFILE_EXCL);
      chmodSync(target, path === "bin/forge" ? 0o755 : 0o644);
      utimesSync(target, fixedTime, fixedTime);
    }
  }
  for (const path of paths.filter((path) => entries.get(path) === "directory").reverse()) {
    chmodSync(join(destination, path), 0o755);
    utimesSync(join(destination, path), fixedTime, fixedTime);
  }
  chmodSync(destination, 0o755);
  utimesSync(destination, fixedTime, fixedTime);
  return paths;
}

/** Assemble and validate the four release artifacts before moving them into dist-release. */
function packagePortable(root: string): void {
  const version = checkVersion(root);
  const entries = inputEntries(root);
  const installer = join(root, "scripts", "install.sh");
  const installerStatus = lstatSync(installer, { throwIfNoEntry: false });
  if (!installerStatus?.isFile() || !(installerStatus.mode & 0o111)) fail(installer);
  const output = join(root, "dist-release");
  const outputStatus = lstatSync(output, { throwIfNoEntry: false });
  if (outputStatus && !outputStatus.isDirectory()) fail(output);
  if (!outputStatus) mkdirSync(output);
  const staging = mkdtempSync(join(output, ".package-"));
  try {
    const name = "forge-kit-v" + version;
    const archive = name + "-darwin.tar";
    const compressed = archive + ".gz";
    const files = stage(root, join(staging, name), entries);
    const members = [name, ...files.map((path) => name + "/" + path)];
    const list = join(staging, "members.txt");
    writeFileSync(list, members.join("\n") + "\n");
    run(
      [
        "/usr/bin/tar",
        "-cf",
        archive,
        "--format=ustar",
        "--no-xattrs",
        "--no-acls",
        "--no-mac-metadata",
        "--uid",
        "0",
        "--gid",
        "0",
        "--uname",
        "root",
        "--gname",
        "wheel",
        "--no-recursion",
        "-T",
        list,
      ],
      staging,
    );
    run(["/usr/bin/gzip", "-n", archive], staging);
    const recorded = run(["/usr/bin/tar", "-tf", compressed], staging)
      .trimEnd()
      .split("\n")
      .map((path) => path.replace(/\/$/, ""));
    if (JSON.stringify(recorded) !== JSON.stringify(members)) throw new Error("Archive member mismatch");
    const checksum = run(["/usr/bin/shasum", "-a", "256", compressed], staging);
    if (!checksum.match(/^[a-f0-9]{64}  /) || checksum.slice(66).trim() !== compressed)
      throw new Error("Unexpected archive checksum");
    for (const file of [compressed + ".sha256", "SHA256SUMS.txt"]) {
      writeFileSync(join(staging, file), checksum);
      run(["/usr/bin/shasum", "-a", "256", "-c", file], staging);
    }
    const packagedInstaller = join(staging, "install.sh");
    copyFileSync(installer, packagedInstaller);
    chmodSync(packagedInstaller, 0o755);
    if (!readFileSync(packagedInstaller).equals(readFileSync(installer)))
      throw new Error("Installer copy mismatch");
    const artifacts = [compressed, compressed + ".sha256", "SHA256SUMS.txt", "install.sh"];
    for (const file of artifacts) {
      const destination = lstatSync(join(output, file), { throwIfNoEntry: false });
      if (destination && !destination.isFile()) fail(join(output, file));
    }
    for (const file of artifacts) renameSync(join(staging, file), join(output, file));
    console.log("Packaged " + compressed + "\n" + checksum.trimEnd());
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

try {
  packagePortable(join(import.meta.dir, ".."));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
