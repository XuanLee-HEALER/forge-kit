import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { CORE_SKILLS } from "../src/assets/skills";
import { atomicWriteFile, isPathWithin, withBoundRegularFile } from "../src/shared/fs-safe";
import { localPath } from "../src/shared/local-files";

const sourceRoot = "dev-skills";
const targetRoot = ".agents/skills";
const validId = /^[a-zA-Z0-9][\w-]*$/;
const coreIds = new Set<string>(CORE_SKILLS);

type EntryKind = "directory" | "file";
type Mapping = { source: string; target: string; kind: EntryKind };

/** Check every existing path component and reject alternate directory entry names. */
function checkedPath(root: string, rel: string, kind: EntryKind, required: boolean) {
  let path = root;
  const segments = rel.split("/");
  for (let index = 0; index < segments.length; index++) {
    const prefix = segments.slice(0, index + 1).join("/");
    try {
      path = localPath(root, prefix);
    } catch (error) {
      throw new Error(`${prefix}: ${String(error).replaceAll(root + "/", "")}`);
    }
    const status = lstatSync(path, { throwIfNoEntry: false });
    if (!status) {
      if (required) throw new Error(`${prefix}: missing ${kind}`);
      continue;
    }
    const expected = index === segments.length - 1 ? kind : "directory";
    if (!(expected === "directory" ? status.isDirectory() : status.isFile()))
      throw new Error(`${prefix}: expected ordinary ${expected}`);
    if (!readdirSync(dirname(path)).includes(basename(path)))
      throw new Error(`${prefix}: path aliases an existing entry`);
    if (!isPathWithin(root, realpathSync.native(path))) throw new Error(`${prefix}: path escapes repository`);
  }
  return { path, status: lstatSync(path, { throwIfNoEntry: false }) };
}

/** Inspect only the existing projection of a mapped skill, including retained entries. */
function checkTargetTree(root: string, rel: string) {
  const { path, status } = checkedPath(root, rel, "directory", false);
  if (!status) return;
  for (const name of readdirSync(path).sort()) {
    const child = `${rel}/${name}`;
    const childStatus = lstatSync(`${path}/${name}`);
    if (childStatus.isSymbolicLink()) throw new Error(`${child}: Symlink in development skill projection`);
    if (childStatus.isDirectory()) checkTargetTree(root, child);
    else if (!childStatus.isFile()) throw new Error(`${child}: expected ordinary file or directory`);
  }
}

/** Plan every mapping before creating any directory or replacing any file. */
function plan(root: string): Mapping[] {
  const source = checkedPath(root, sourceRoot, "directory", true).path;
  checkedPath(root, targetRoot, "directory", false);
  const mappings: Mapping[] = [];
  const plannedPaths = new Set<string>();

  function visit(rel: string, kind: EntryKind) {
    const source = `${sourceRoot}/${rel}`;
    const target = `${targetRoot}/${rel}`;
    const { path } = checkedPath(root, source, kind, true);
    checkedPath(root, target, kind, false);
    // A case-insensitive destination may resolve two source names to one entry.
    const key = target.normalize("NFD").toLowerCase();
    if (plannedPaths.has(key)) throw new Error(`${target}: conflicting mapped path`);
    plannedPaths.add(key);
    mappings.push({ source, target, kind });
    if (kind !== "directory") return;
    for (const name of readdirSync(path).sort()) {
      const child = `${rel}/${name}`;
      const status = lstatSync(`${path}/${name}`);
      if (status.isSymbolicLink()) throw new Error(`${sourceRoot}/${child}: Symlink in development skill`);
      if (!status.isDirectory() && !status.isFile())
        throw new Error(`${sourceRoot}/${child}: expected ordinary file or directory`);
      visit(child, status.isDirectory() ? "directory" : "file");
    }
  }

  for (const id of readdirSync(source).sort()) {
    if (!validId.test(id)) throw new Error(`${sourceRoot}/${id}: invalid skill ID`);
    if (coreIds.has(id.toLowerCase())) throw new Error(`${sourceRoot}/${id}: core skill conflict`);
    checkTargetTree(root, `${targetRoot}/${id}`);
    visit(id, "directory");
  }
  return mappings;
}

function ensureDirectory(root: string, rel: string) {
  const { path, status } = checkedPath(root, rel, "directory", false);
  if (!status) mkdirSync(path);
}

/** Publish independent ordinary files only after the entire source and target pass preflight. */
export function syncDevSkills(root = resolve(import.meta.dir, "..")) {
  root = realpathSync.native(root);
  const mappings = plan(root);
  ensureDirectory(root, ".agents");
  ensureDirectory(root, targetRoot);
  for (const entry of mappings) {
    const source = checkedPath(root, entry.source, entry.kind, true);
    if (entry.kind === "directory") {
      ensureDirectory(root, entry.target);
      continue;
    }
    if (!source.status?.isFile()) throw new Error(`${entry.source}: expected ordinary file`);
    const bytes = withBoundRegularFile(source.path, source.status, (fd) => readFileSync(fd));
    const target = checkedPath(root, entry.target, "file", false);
    checkedPath(root, dirname(entry.target), "directory", true);
    atomicWriteFile(target.path, bytes, { mode: source.status.mode & 0o777 });
  }
  console.log(`Synced ${mappings.filter((item) => item.kind === "file").length} development skill file(s).`);
}

if (import.meta.main) {
  try {
    syncDevSkills();
  } catch (error) {
    console.error(`Development skill sync failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
