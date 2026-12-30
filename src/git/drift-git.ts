import { realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isPathWithin } from "../shared/fs-safe";
import { decodeChangedPaths } from "./changed-paths";
import { commitRevisionArguments } from "./commit-revision";
import { isOid, isolateReadEnvironment, offlineGitInvocation, runProcess } from "./git";
import { withTemporaryObjects } from "./temporary-objects";

const outputLimit = 32 * 1024 * 1024;

/** Diagnostics safe to expose at the CLI boundary. Never include child output or input values. */
export class DriftError extends Error {}

export function driftText(bytes: Uint8Array) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new DriftError("Git drift received invalid UTF-8");
  }
}

/** Execute a bounded offline Git operation. Only explicitly recognized exit statuses are admissible. */
export function driftGit(
  dir: string,
  args: string[],
  operation: string,
  exits: readonly number[] = [0],
  attributeSource?: string,
) {
  const { argv, env } = offlineGitInvocation(dir, [
    "-c",
    "advice.graftFileDeprecated=false",
    ...(attributeSource ? ["--attr-source=" + attributeSource] : []),
    ...args,
  ]);
  isolateReadEnvironment(env);
  const offlineSettings = new Set([
    "GIT_OPTIONAL_LOCKS",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_NO_LAZY_FETCH",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_TERMINAL_PROMPT",
    "GIT_ALLOW_PROTOCOL",
    "GIT_ATTR_NOSYSTEM",
  ]);
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_") && !offlineSettings.has(key)) delete env[key];
  }
  env.GIT_GRAFT_FILE = "/dev/null";
  if (attributeSource) env.GIT_ATTR_SOURCE = attributeSource;
  let bytes: Uint8Array = new Uint8Array();
  const result = runProcess(argv, {
    env,
    maxBuffer: outputLimit,
    onOutput: (stdout) => {
      bytes = stdout;
    },
  });
  if (result.termination || result.outputLimitExceeded || result.stderr || !exits.includes(result.code))
    throw new DriftError("Git drift failed: " + operation);
  return { code: result.code, bytes, text: driftText(bytes) };
}

export function validateDriftRevision(revision: string, role: string) {
  if (!revision || revision.startsWith("-") || /\p{Cc}/u.test(revision))
    throw new DriftError("Invalid Git drift " + role + " revision");
}

/** Resolve a single revision without ever passing the original spelling to subsequent Git commands. */
export function resolveDriftCommit(dir: string, revision: string, role: string) {
  validateDriftRevision(revision, role);
  return driftOid(driftGit(dir, commitRevisionArguments(revision), "resolve " + role + " commit").text);
}

export function driftOid(text: string) {
  const oid = text.slice(0, -1);
  if (!text.endsWith("\n") || !isOid(oid))
    throw new DriftError("Git drift received invalid commit or object ID");
  return oid;
}

/** A path is opaque apart from the repository-relative framing required by Git's tree protocol. */
export function driftPath(path: string) {
  if (!path || isAbsolute(path) || path.split("/").some((part) => !part || part === "." || part === ".."))
    throw new DriftError("Git drift received invalid repository path");
  return path;
}

export function driftPaths(bytes: Uint8Array) {
  return decodeChangedPaths(bytes, () => {
    throw new DriftError("Git drift received malformed paths");
  }).map(driftPath);
}

export function sortedPaths(paths: Iterable<string>) {
  return [...new Set(paths)].sort();
}

export function isDriftAncestor(dir: string, left: string, right: string) {
  const result = driftGit(dir, ["merge-base", "--is-ancestor", left, right], "ancestor check", [0, 1]);
  if (result.bytes.length) throw new DriftError("Git drift received invalid ancestor result");
  return result.code === 0;
}

export function driftMergeBase(dir: string, left: string, right: string) {
  const result = driftGit(dir, ["merge-base", left, right], "merge base", [0, 1]);
  if (result.code === 1) {
    if (result.bytes.length) throw new DriftError("Git drift received invalid merge base");
    return undefined;
  }
  return driftOid(result.text);
}

function gitDirectory(dir: string, args: string[]) {
  const value = driftGit(dir, ["rev-parse", "--path-format=absolute", ...args], "repository location").text;
  const path = value.slice(0, -1);
  if (!value.endsWith("\n") || !isAbsolute(path) || /[\r\n\0]/.test(path))
    throw new DriftError("Git drift received invalid repository location");
  return realpathSync(path);
}

/** Reject incomplete history before comparing commits. */
export function checkDriftRepository(dir: string) {
  if (driftGit(dir, ["rev-parse", "--is-shallow-repository"], "history boundary").text !== "false\n")
    throw new DriftError("Git drift requires complete history");
}

/** Refuse unsupported local merge drivers only when a real three-way simulation is needed. */
export function checkDriftMergeConfig(dir: string) {
  const config = driftGit(
    dir,
    ["config", "--name-only", "--get-regexp", "^merge\\.(default|.*\\.(driver|recursive))$"],
    "merge configuration",
    [0, 1],
  );
  if (config.code !== 1 || config.bytes.length)
    throw new DriftError("Git drift does not support custom merge drivers or defaults");
}

/** Create a temporary bare store that reads original objects through an alternate. */
export function withDriftObjects<T>(dir: string, operation: (store: string) => T): T {
  const format = driftGit(dir, ["rev-parse", "--show-object-format"], "object format").text;
  if (format !== "sha1\n" && format !== "sha256\n")
    throw new DriftError("Git drift unsupported object format");
  const objects = gitDirectory(dir, ["--git-path", "objects"]);
  const boundaries = [
    gitDirectory(dir, ["--show-toplevel"]),
    gitDirectory(dir, ["--git-dir"]),
    gitDirectory(dir, ["--git-common-dir"]),
    objects,
  ];
  if (/[\r\n\0]/.test(objects)) throw new DriftError("Git drift received invalid object location");
  const root = realpathSync(tmpdir());
  if (boundaries.some((path) => isPathWithin(path, root)))
    throw new DriftError("Git drift temporary store must be outside the checkout and Git directories");
  return withTemporaryObjects(root, "forge-git-drift-", (store) => {
    driftGit(
      store,
      ["init", "--bare", "--template=", "-b", "forge-drift", "--object-format=" + format.trim()],
      "initialize temporary store",
    );
    writeFileSync(join(store, "objects/info/alternates"), objects + "\n", { mode: 0o600 });
    driftGit(store, ["config", "core.attributesFile", "/dev/null"], "configure temporary store");
    return operation(store);
  });
}

function diff(store: string, base: string, head: string, selection: "--name-only" | "--numstat") {
  return driftGit(
    store,
    [
      "diff-tree",
      "-r",
      "--no-commit-id",
      selection,
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--ignore-submodules=none",
      base,
      head,
      "--",
    ],
    "compare commit trees",
    [0],
    head,
  ).bytes;
}

export function driftChangedPaths(store: string, base: string, head: string) {
  return sortedPaths(driftPaths(diff(store, base, head, "--name-only")));
}

export interface DriftStat {
  added: number | null;
  deleted: number | null;
}

function statCount(value: string) {
  if (value === "-") return null;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)))
    throw new DriftError("Git drift received invalid numstat count");
  return Number(value);
}

/** Decode only the first two TABs as field separators; the remainder is the original filename. */
export function parseDriftNumstat(bytes: Uint8Array) {
  const records = decodeChangedPaths(bytes, () => {
    throw new DriftError("Git drift received malformed numstat");
  });
  const stats = new Map<string, DriftStat>();
  for (const record of records) {
    const first = record.indexOf("\t");
    const second = record.indexOf("\t", first + 1);
    if (first < 0 || second < 0) throw new DriftError("Git drift received malformed numstat");
    const path = driftPath(record.slice(second + 1));
    const added = statCount(record.slice(0, first));
    const deleted = statCount(record.slice(first + 1, second));
    const previous = stats.get(path);
    if (
      (added === null) !== (deleted === null) ||
      (previous && (previous.added !== added || previous.deleted !== deleted))
    )
      throw new DriftError("Git drift received inconsistent numstat");
    stats.set(path, { added, deleted });
  }
  return stats;
}

export function driftStats(store: string, base: string, head: string) {
  return parseDriftNumstat(diff(store, base, head, "--numstat"));
}
