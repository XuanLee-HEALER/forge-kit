import { lstatSync, readdirSync, readSync, realpathSync, fstatSync, type Stats } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { isPathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { canonicalizeMaybePath } from "../../shared/path";
import { readGitWorktrees } from "../../git/worktrees";
import { readInstanceConfig } from "../../workbench/instance-config";
import { protectReportLookup } from "./runs-reference";
import type { LedgerReader } from "../base/types";

const staticLocks = new Set([
  "bun.lock",
  "yarn.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "Pipfile.lock",
  "flake.lock",
  "deno.lock",
  "mix.lock",
]);

/** Marker paths are intentionally conservative, independent of process age or task status. */
export function activityMarker(name: string) {
  return (
    /^lease-.*\.json(?:\.|$)/.test(name) ||
    ((name.endsWith(".lock") || name.endsWith(".active")) && !staticLocks.has(name))
  );
}

function safeText(path: string, device: number): string {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.dev !== device || stat.size > 65536) throw new Error("Unsafe activity record");
  return withBoundRegularFile(path, stat, (fd, opened) => {
    if (opened.size > 65536) throw new Error("Oversized activity record");
    const data = Buffer.alloc(opened.size + 1);
    let size = 0;
    while (size < data.length) {
      const read = readSync(fd, data, size, data.length - size, size);
      if (!read) break;
      size += read;
    }
    const after = fstatSync(fd);
    if (size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs)
      throw new Error("Activity record changed");
    return data.toString("utf8", 0, size);
  });
}

/** Keep scheduler slots, attached or registered checkouts, and lexical/physical reference paths. */
export function livePaths(
  ledger: LedgerReader,
  runs: string,
  taskRoot: string,
  device: number,
  inputs: readonly string[],
  containers: Set<string>,
) {
  const paths = new Set<string>();
  function protect(raw: string) {
    if (!raw.trim() || /\p{Cc}/u.test(raw)) throw new Error("Invalid checkout reference");
    const absolute = resolve(ledger.workbenchRoot, raw);
    const lookup = isAbsolute(raw) ? raw : ledger.workbenchRoot + "/" + raw;
    let physical: string;
    try {
      physical = realpathSync.native(lookup);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // Missing references are absent only if no dangling final entry exists.
      if (lstatSync(lookup, { throwIfNoEntry: false })) throw new Error("Unresolved checkout reference");
      physical = canonicalizeMaybePath(absolute);
    }
    const dependencies = new Set<string>();
    if (absolute !== physical || lookup.split("/").includes("..")) {
      protectReportLookup(lookup, runs, dependencies, containers);
    }
    for (const entry of [absolute, physical, ...dependencies]) {
      if (!isPathWithin(runs, entry)) continue;
      if (isPathWithin(entry, taskRoot)) paths.add(taskRoot);
      else if (isPathWithin(taskRoot, entry)) paths.add(entry);
    }
  }
  for (const input of inputs) {
    if (!lstatSync(input).isFile()) throw new Error("Uncertain verification input");
    protect(input);
  }
  const slots = join(runs, "@verify-slots");
  const slotStat = lstatSync(slots, { throwIfNoEntry: false });
  if (slotStat) {
    if (!slotStat.isDirectory() || slotStat.dev !== device) throw new Error("Unsafe verification slots");
    for (const name of readdirSync(slots)) {
      const slot = JSON.parse(safeText(join(slots, name), device)) as { lease?: unknown; token?: unknown };
      if (
        !/^\d+\.json$/.test(name) ||
        !slot ||
        typeof slot.lease !== "string" ||
        !isAbsolute(slot.lease) ||
        typeof slot.token !== "string" ||
        !/^[a-zA-Z0-9-]{1,80}$/.test(slot.token)
      )
        throw new Error("Uncertain verification slot");
      const parts = relative(runs, slot.lease).split("/");
      if (
        parts.length !== 3 ||
        parts[0] === ".." ||
        parts[1] !== "verify" ||
        !/^lease-[\w-]+\.json$/.test(parts[2])
      )
        throw new Error("Uncertain verification ownership");
      if (parts[0].toLowerCase() === basename(taskRoot).toLowerCase()) paths.add(taskRoot);
      protect(slot.lease);
    }
  }
  const verify = join(taskRoot, "verify");
  const verifyStat = lstatSync(verify, { throwIfNoEntry: false });
  if (verifyStat) {
    if (!verifyStat.isDirectory() || verifyStat.dev !== device || readdirSync(verify).some(activityMarker))
      paths.add(taskRoot);
  }

  // Inspect both registered mounts and attachments from every task. A terminal task can
  // still have an attached checkout, and a registered checkout can belong to another task.
  const registered = new Set(readInstanceConfig(ledger.workbenchRoot).repos);
  for (const { task_id } of ledger.db.query<{ task_id: string }, []>("SELECT task_id FROM tasks").all()) {
    for (const attachment of ledger.getTaskRepos(task_id)) {
      if (attachment.worktree) protect(attachment.worktree);
      registered.add(attachment.repo);
    }
  }
  for (const repo of registered) {
    const primary = resolve(ledger.workbenchRoot, repo);
    protect(primary);
    if (!lstatSync(join(primary, ".git"), { throwIfNoEntry: false })) continue;
    const trees = readGitWorktrees(ledger.workbenchRoot, primary, (path) => {
      if (!isAbsolute(path)) throw new Error("Uncertain worktree registry path");
      protect(path);
    });
    if (!trees) throw new Error("Uncertain registered worktrees");
    for (const tree of trees) protect(tree.path);
  }
  return paths;
}

/** Preserve references in bounded JSON marker files. Unknown marker contents retain their scope. */
export function markerReferences(
  path: string,
  names: string[],
  device: number,
  root: string,
  paths: Set<string>,
  containers: Set<string>,
) {
  for (const name of names.filter(activityMarker)) {
    const entry = join(path, name);
    const lease = /^lease-.*\.json$/.test(name);
    const stat = lstatSync(entry);
    if (!lease && (!stat.isFile() || stat.dev !== device || stat.size > 65536)) continue;
    const text = safeText(entry, device).trim();
    if (!lease && !text.startsWith("{") && !text.startsWith("[")) continue;
    const record: unknown = JSON.parse(text);
    if (!record || typeof record !== "object") throw new Error("Uncertain lease");
    let uncertain = false;
    const addTarget = (target: string) => {
      if (isPathWithin(root, target)) paths.add(target);
      else if (isPathWithin(target, root)) paths.add(root);
    };
    const visit = (value: unknown, key?: string) => {
      if (
        typeof value === "string" &&
        (isAbsolute(value) || (key && /(?:path|dir|checkout|worktree|lease|cwd)$/i.test(key)))
      ) {
        const lookup = isAbsolute(value) ? value : path + "/" + value;
        const absolute = resolve(lookup);
        const dependencies = new Set<string>();
        addTarget(absolute);
        try {
          const physical = realpathSync.native(lookup);
          addTarget(physical);
          if (absolute !== physical || lookup.split("/").includes(".."))
            protectReportLookup(lookup, root, dependencies, containers);
        } catch {
          // Retain the uncertain source scope after visiting every sibling reference.
          uncertain = true;
          try {
            // Keep any lookup aliases we can establish even for a missing output.
            protectReportLookup(lookup, root, dependencies, containers);
          } catch {
            // The partial lookup dependencies and the uncertain scope remain protected.
          }
        } finally {
          for (const target of dependencies) addTarget(target);
        }
      } else if (value && typeof value === "object") {
        for (const [childKey, child] of Object.entries(value)) visit(child, childKey);
      }
    };
    visit(record);
    if (uncertain) throw new Error("Unresolved lease reference");
  }
}

/** Discover activity below a retained directory as well; its markers can cover sibling paths. */
export function retainedActivity(
  path: string,
  device: number,
  root: string,
  paths: Set<string>,
  containers: Set<string>,
  names: string[] | undefined,
  uncertainty: Set<string>,
  sourceRoot = root,
  gitCheckout?: string,
  visitRetained?: (entry: string, stat: Stats) => void,
) {
  try {
    const children = names ?? readdirSync(path);
    if (gitCheckout && children.some(activityMarker)) paths.add(gitCheckout);
    for (const name of children.filter(activityMarker)) {
      try {
        markerReferences(path, [name], device, root, paths, containers);
      } catch {
        uncertainty.add(sourceRoot);
        if (isPathWithin(root, sourceRoot)) paths.add(sourceRoot);
      }
    }
    for (const name of children) {
      const entry = join(path, name);
      const stat = lstatSync(entry);
      if (stat.dev !== device) throw new Error("Cross-device retained entry");
      visitRetained?.(entry, stat);
      if (stat.isDirectory())
        retainedActivity(
          entry,
          device,
          root,
          paths,
          containers,
          undefined,
          uncertainty,
          sourceRoot,
          gitCheckout,
          visitRetained,
        );
    }
  } catch {
    uncertainty.add(sourceRoot);
    if (isPathWithin(root, sourceRoot)) paths.add(sourceRoot);
  }
}

type ActivityReferences = { paths: Set<string>; containers: Set<string> };

/** Read references originating outside the target task, including unselected tasks. */
export function crossTaskActivity(
  runs: string,
  taskRoot: string,
  device: number,
  paths: Set<string>,
  uncertainty: Set<string>,
  containers: Set<string>,
  cache?: Map<string, ActivityReferences>,
) {
  for (const name of readdirSync(runs)) {
    if (name === basename(taskRoot) || name === "@verify-slots") continue;
    const source = join(runs, name);
    const stat = lstatSync(source);
    if (!stat.isDirectory()) continue;
    if (stat.dev !== device) {
      uncertainty.add(source);
      continue;
    }
    let references = cache?.get(source);
    if (!references) {
      references = { paths: new Set<string>(), containers: new Set<string>() };
      retainedActivity(
        source,
        device,
        runs,
        references.paths,
        references.containers,
        undefined,
        uncertainty,
        source,
      );
      cache?.set(source, references);
    }
    for (const entry of references.paths) {
      if (isPathWithin(entry, taskRoot)) paths.add(taskRoot);
      else if (isPathWithin(taskRoot, entry)) paths.add(entry);
    }
    for (const entry of references.containers) {
      if (isPathWithin(taskRoot, entry)) containers.add(entry);
    }
  }
}
