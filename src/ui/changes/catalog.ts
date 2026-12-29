import { isOid } from "../../git/git";
import type { buildTaskFileMarks } from "./file-marks";
import { changePath, GitReadUnavailable } from "../http/readonly-git";
import { redactUiText } from "../../instance-registry/response-redaction";

export type ChangeStatus = "A" | "M" | "D" | "R" | "C" | "T" | "U";
export type ChangedFile = {
  path: string;
  old_path: string | null;
  status: ChangeStatus;
  added: number | null;
  deleted: number | null;
  binary: boolean;
};

function badRecords(): never {
  throw new GitReadUnavailable("Git returned inconsistent or unreadable change records.");
}

function records(output: string) {
  if (!output) return [];
  if (!output.endsWith("\0")) return badRecords();
  return output.slice(0, -1).split("\0");
}

function count(value: string) {
  if (value === "-") return null;
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number)) return badRecords();
  return number;
}

function pairKey(path: string, old: string | null) {
  if (!changePath(path) || (old !== null && !changePath(old))) return badRecords();
  return JSON.stringify([path, old]);
}

/** Join independent NUL-delimited Git streams by the exact raw pathname or rename pair. */
export function filesFromGit(numstat: string, names: string): ChangedFile[] {
  const stats = records(numstat);
  const indexed = new Map<string, { added: number | null; deleted: number | null; binary: boolean }>();
  for (let i = 0; i < stats.length; ) {
    const match = /^([^\t]+)\t([^\t]+)\t([\s\S]*)$/.exec(stats[i++]);
    if (!match) return badRecords();
    const added = count(match[1]);
    const deleted = count(match[2]);
    const old = match[3] ? null : stats[i++];
    const path = match[3] || stats[i++];
    const key = pairKey(path, old);
    if ((added === null) !== (deleted === null) || indexed.has(key)) return badRecords();
    indexed.set(key, { added, deleted, binary: added === null });
  }
  const entries = records(names);
  const files: ChangedFile[] = [];
  for (let i = 0; i < entries.length; ) {
    const field = entries[i++];
    if (!/^(?:[ADTUM]|M\d{1,3}|[RC]\d{1,3})$/.test(field)) return badRecords();
    const status = field[0] as ChangeStatus;
    const old_path = status === "R" || status === "C" ? entries[i++] : null;
    const path = entries[i++];
    const key = pairKey(path, old_path);
    const stats = indexed.get(key);
    if (!stats) return badRecords();
    indexed.delete(key);
    files.push({ path, old_path, status, ...stats });
  }
  if (indexed.size) return badRecords();
  return files;
}

/** Map complete Git history pairs while preserving each full object ID for membership checks. */
export function commitsFromGit(output: string, oidLength: number) {
  const rows = records(output);
  const commits: { sha: string; title: string }[] = [];
  const visited = new Set<string>();
  if (rows.length % 2) return badRecords();
  for (let i = 0; i < rows.length; i += 2) {
    const [sha, title] = [rows[i], rows[i + 1]];
    if (sha.length !== oidLength || !isOid(sha) || visited.has(sha)) return badRecords();
    visited.add(sha);
    commits.push({ sha, title: redactUiText(title) });
  }
  return commits;
}

/** Derive display paths and advisory marks without using redacted values as raw Git inputs. */
export function displayFile(file: ChangedFile, marks: ReturnType<typeof buildTaskFileMarks>) {
  const paths = file.old_path === null ? [file.path] : [file.path, file.old_path];
  return {
    ...file,
    path: redactUiText(file.path),
    old_path: file.old_path === null ? null : redactUiText(file.old_path),
    locked_test: paths.some(marks.locked),
    restricted_path: paths.some(marks.restricted),
  };
}
