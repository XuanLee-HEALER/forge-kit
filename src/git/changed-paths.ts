import { isOid, offlineGitInvocation, runProcess } from "./git";

const maxPathBytes = 32 * 1024 * 1024;

/** Decode Git's NUL-delimited path names without substitutions, trimming or normalization. */
export function decodeChangedPaths(bytes: Uint8Array, invalid: (reason: string) => never): string[] {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return invalid("undecodable changed paths");
  }
  if (!decoded) return [];
  if (!decoded.endsWith("\0")) return invalid("truncated changed paths");
  const paths = decoded.slice(0, -1).split("\0");
  if (paths.includes("")) return invalid("empty changed path");
  return paths;
}

function readGitBytes(dir: string, args: string[], operation: string) {
  const { argv, env } = offlineGitInvocation(dir, args);
  let bytes: Uint8Array = new Uint8Array();
  const result = runProcess(argv, {
    env,
    maxBuffer: maxPathBytes,
    onOutput: (stdout) => {
      bytes = stdout;
    },
  });
  if (result.code || result.termination || result.outputLimitExceeded || bytes.length > maxPathBytes) {
    const reason =
      result.termination ?? (result.outputLimitExceeded ? "output limit exceeded" : result.stderr.trimEnd());
    throw new Error(operation + (reason ? ": " + reason : " (Git exit " + result.code + ")"));
  }
  return bytes;
}

/** A declared base that cannot identify a local commit. */
export class ChangedPathsBaseError extends Error {}

function requireCommit(dir: string, role: string, oid: string) {
  const kind = readGitBytes(dir, ["cat-file", "-t", oid], "Cannot read Git " + role + " commit");
  if (Buffer.from(kind).toString("ascii") !== "commit\n")
    throw new Error("Git " + role + " must identify a commit: " + oid);
}

/** Read a canonical repo-relative path set from two full local commit IDs, with both rename sides. */
export function readChangedCommitPaths(dir: string, base: string | null, head: string): string[] {
  const invalid = "Changed paths require full Git commit IDs for the attachment base and candidate";
  if (base !== null && !isOid(base)) throw new ChangedPathsBaseError(invalid);
  if (!base || !isOid(head)) throw new Error(invalid);
  try {
    requireCommit(dir, "base", base);
  } catch (error) {
    throw new ChangedPathsBaseError((error as Error).message, { cause: error });
  }
  requireCommit(dir, "candidate", head);
  const bytes = readGitBytes(
    dir,
    [
      "diff-tree",
      "-r",
      "--no-commit-id",
      "--name-only",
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
    "Cannot compare Git base and candidate trees",
  );
  const paths = decodeChangedPaths(bytes, (reason) => {
    throw new Error("Cannot read Git changed paths: " + reason);
  });
  if (paths.some((path) => path.includes("\n")))
    throw new Error("Cannot represent Git changed paths as lines: a pathname contains LF");
  return [...new Set(paths)].sort();
}
