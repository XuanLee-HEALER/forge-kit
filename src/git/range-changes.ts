import { isOid, offlineGitInvocation, runProcess } from "./git";

type GitEdge = { path: string; mode: string; oid: string };
export type GitRangeChange = {
  status: string;
  oldPath: string | null;
  newPath: string | null;
  oldFile: GitEdge | null;
  newFile: GitEdge | null;
  added: number | null;
  deleted: number | null;
};

const readLimit = 32 * 1024 * 1024;
const hexSha = /^(?:[a-f0-9]{4,64})$/i;

function read(cwd: string, args: string[], attributes?: string) {
  const { argv, env } = offlineGitInvocation(cwd, args);
  // Let the request scope validate the command before applying this fixed local override.
  argv.splice(argv.length - args.length, 0, "-c", "advice.graftFileDeprecated=false");
  env.GIT_GRAFT_FILE = "/dev/null";
  env.GIT_ATTR_SOURCE = attributes;
  env.GIT_DIFF_OPTS = undefined;
  let output = "";
  const result = runProcess(argv, {
    env,
    maxBuffer: readLimit,
    onOutput: (bytes) => {
      output = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    },
  });
  return { ...result, output };
}

function parsedOid(output: string) {
  const oid = output.replace(/\n$/, "");
  return isOid(oid) ? oid : null;
}

/** Resolve a Git SHA or unique hexadecimal abbreviation to a commit object, independently of ref names. */
export function resolveGitCommit(cwd: string, sha: string) {
  if (!hexSha.test(sha)) throw new Error("Invalid Git commit SHA: " + sha);
  const prefix = sha.toLowerCase();
  const matches = read(cwd, ["rev-parse", "--disambiguate=" + prefix]);
  if (matches.code) throw new Error("Cannot resolve Git commit SHA: " + sha);
  const candidates = matches.output ? matches.output.trimEnd().split("\n") : [];
  const exact = candidates.find((candidate) => candidate === prefix);
  if (!exact && candidates.length > 1) throw new Error("Ambiguous Git commit SHA: " + sha);
  const oid = exact ?? candidates[0];
  if (!oid || !isOid(oid) || !oid.startsWith(prefix)) throw new Error("Missing Git commit object: " + sha);
  const object = read(cwd, ["cat-file", "-t", oid]);
  if (object.code || object.output !== "commit\n")
    throw new Error("Missing or invalid Git commit object: " + sha);
  return oid;
}

/** Read the exact local branch reference and require a commit at its tip. */
export function readGitBranchHead(cwd: string, branch: string) {
  const branchRef = "refs/heads/" + branch;
  const result = read(cwd, ["show-ref", "--verify", "--hash", "--", branchRef]);
  const oid = parsedOid(result.output);
  if (result.code || !oid) throw new Error("Cannot read local branch HEAD: " + branch);
  return resolveGitCommit(cwd, oid);
}

/** Check fixed commit ancestry and distinguish an unrelated pair from an unavailable graph. */
export function isGitAncestor(cwd: string, ancestor: string, target: string) {
  if (!isOid(ancestor) || !isOid(target)) throw new Error("Ancestry requires full Git commit IDs");
  const result = read(cwd, ["merge-base", "--is-ancestor", ancestor, target]);
  if (result.code > 1 || result.termination || result.stderr)
    throw new Error("Cannot prove Git ancestry for " + ancestor + ".." + target);
  return result.code === 0;
}

function invalidDiff(): never {
  throw new Error("Cannot decode complete Git file change statistics");
}

function count(value: string): number | null {
  if (value === "-") return null;
  const numeric = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(numeric) ? numeric : invalidDiff();
}

/** Decode paired NUL-delimited Git raw and numstat records without interpreting pathname characters. */
function decodeDiff(output: string): GitRangeChange[] {
  if (!output) return [];
  if (!output.endsWith("\0")) invalidDiff();
  const fields = output.slice(0, -1).split("\0");
  const raw: Omit<GitRangeChange, "added" | "deleted">[] = [];
  let offset = 0;
  while (fields[offset]?.startsWith(":")) {
    const parts = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([ADMRT])(?:\d{1,3})?$/.exec(fields[offset++]);
    if (!parts) invalidDiff();
    const [, oldMode, newMode, oldOid, newOid, status] = parts;
    const path = fields[offset++];
    const dest = status === "R" ? fields[offset++] : path;
    if (!isOid(oldOid) || !isOid(newOid) || !path || !dest) invalidDiff();
    const oldFile = status === "A" ? null : { path, mode: oldMode, oid: oldOid };
    const newFile = status === "D" ? null : { path: dest, mode: newMode, oid: newOid };
    raw.push({ status, oldFile, newFile, oldPath: oldFile?.path ?? null, newPath: newFile?.path ?? null });
  }
  const seen = new Set<string>();
  const entries = raw.map((entry) => {
    const stats = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[offset++] ?? "");
    if (!stats) invalidDiff();
    const [, addedField, deletedField, path] = stats;
    const matchesPath =
      entry.status === "R"
        ? !path && fields[offset++] === entry.oldPath && fields[offset++] === entry.newPath
        : path === (entry.newPath ?? entry.oldPath);
    const added = count(addedField);
    const deleted = count(deletedField);
    const key = JSON.stringify([entry.oldPath, entry.newPath]);
    if (!matchesPath || (added === null) !== (deleted === null) || seen.has(key)) invalidDiff();
    seen.add(key);
    return { ...entry, added, deleted };
  });
  if (offset !== fields.length) invalidDiff();
  return entries;
}

/** Inspect two fixed objects in one offline Git diff; reject unavailable or partial output. */
export function readGitRangeChanges(cwd: string, base: string, head: string): GitRangeChange[] {
  if (!isOid(base) || !isOid(head)) throw new Error("Git file statistics require full object IDs");
  const result = read(
    cwd,
    [
      "diff-tree",
      "-r",
      "--no-commit-id",
      "--raw",
      "--numstat",
      "--no-abbrev",
      "-z",
      "--find-renames=50%",
      "-l0",
      "--diff-algorithm=myers",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--no-color",
      "--ignore-submodules=none",
      "-O/dev/null",
      base,
      head,
      "--",
    ],
    head,
  );
  if (result.code || result.termination || result.outputLimitExceeded || result.stderr)
    throw new Error("Cannot read complete Git file changes for " + base + ".." + head);
  return decodeDiff(result.output);
}

/** Retain both sides of renames and return distinct paths in literal sort order. */
export function gitRangePaths(entries: GitRangeChange[]): string[] {
  const paths = new Set<string>();
  for (const { oldPath, newPath } of entries) {
    if (oldPath !== null) paths.add(oldPath);
    if (newPath !== null) paths.add(newPath);
  }
  return [...paths].sort();
}

/** Read a bounded blob prefix without consuming an arbitrarily large file. */
export async function readGitBlobPrefix(cwd: string, oid: string, limit: number): Promise<Uint8Array> {
  if (!isOid(oid)) throw new Error("Invalid Git blob ID");
  const { argv, env } = offlineGitInvocation(cwd, ["cat-file", "blob", oid]);
  const child = Bun.spawn(argv, { env, stdout: "pipe", stderr: "ignore", timeout: 10_000 });
  const reader = child.stdout.getReader();
  const prefix = new Uint8Array(limit);
  let length = 0;
  try {
    while (length < limit) {
      const { done, value } = await reader.read();
      if (done) {
        if ((await child.exited) !== 0) throw new Error("Cannot read Git blob " + oid);
        break;
      }
      const chunk = value.subarray(0, limit - length);
      prefix.set(chunk, length);
      length += chunk.length;
    }
    if (length === limit) {
      child.kill();
      await child.exited;
    }
    return prefix.subarray(0, length);
  } finally {
    await reader.cancel();
  }
}
