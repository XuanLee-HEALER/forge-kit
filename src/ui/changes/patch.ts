import { GitReadUnavailable, patchLimit } from "../http/readonly-git";
import { redactUiText } from "../../instance-registry/response-redaction";
import type { ChangedFile } from "./catalog";

type Line = {
  type: "context" | "delete" | "add" | "no-newline";
  old_line: number | null;
  new_line: number | null;
  text: string;
};

type Hunk = {
  old_start: number;
  old_count: number;
  new_start: number;
  new_count: number;
  lines: Line[];
};

export type PatchBody = { hunks: Hunk[]; truncated: boolean };

function invalidPatch(): never {
  throw new GitReadUnavailable("The Git patch could not be associated with the selected file.");
}

/** Quote Git's fixed patch header pathname format, which escapes non-ASCII UTF-8 bytes. */
function patchPath(prefix: string, name: string) {
  const path = prefix + name;
  if (/^[\x20-\x7e]+$/.test(path) && !/["\\]/.test(path)) return path;
  const escapes: Readonly<Record<number, string>> = {
    7: "\\a",
    8: "\\b",
    9: "\\t",
    10: "\\n",
    11: "\\v",
    12: "\\f",
    13: "\\r",
    34: '\\"',
    92: "\\\\",
  };
  return (
    '"' +
    Array.from(
      Buffer.from(path),
      (byte) =>
        escapes[byte] ??
        (byte < 32 || byte >= 127 ? "\\" + byte.toString(8).padStart(3, "0") : String.fromCharCode(byte)),
    ).join("") +
    '"'
  );
}

function finishHunk(hunk: Hunk) {
  const old = hunk.lines.filter(({ old_line }) => old_line !== null);
  const next = hunk.lines.filter(({ new_line }) => new_line !== null);
  if (old.length !== hunk.old_count || next.length !== hunk.new_count) return invalidPatch();
  // Full context gives redaction the whole contiguous side, including multiline secret boundaries.
  // If masking changes line cardinality, suppress that side rather than guessing a text-to-line mapping.
  const mask = (rows: Line[], start: number) => {
    if (rows.length && start !== 1) return rows.map(() => "***");
    if (rows.some((line) => line.text.includes("\0"))) return rows.map(() => "***");
    const redacted = redactUiText(rows.map(({ text }) => text).join("\n")).split("\n");
    return redacted.length === rows.length ? redacted : rows.map(() => "***");
  };
  const oldMasked = mask(old, hunk.old_start);
  const nextMasked = mask(next, hunk.new_start);
  let oldIndex = 0;
  let nextIndex = 0;
  for (const line of hunk.lines) {
    const oldText = line.old_line === null ? undefined : oldMasked[oldIndex++];
    const nextText = line.new_line === null ? undefined : nextMasked[nextIndex++];
    if (line.type === "no-newline") continue;
    line.text =
      oldText !== undefined && nextText !== undefined && oldText !== nextText
        ? "***"
        : (oldText ?? nextText ?? "***");
  }
}

/** Keep three context lines around each change after redacting the complete source sides. */
function trimHunk(hunk: Hunk): Hunk[] {
  const windows: { start: number; end: number }[] = [];
  const changed = (line: Line) => line.type === "add" || line.type === "delete";
  for (let i = 0; i < hunk.lines.length; i++) {
    if (!changed(hunk.lines[i])) continue;
    const start = Math.max(0, i - 3);
    while (i + 1 < hunk.lines.length && hunk.lines[i + 1].type !== "context") i++;
    let end = Math.min(hunk.lines.length, i + 4);
    if (hunk.lines[end]?.type === "no-newline") end++;
    const last = windows.at(-1);
    if (last && start <= last.end) last.end = end;
    else windows.push({ start, end });
  }
  let offset = 0;
  let oldPrevious = hunk.old_start - (hunk.old_count ? 1 : 0);
  let newPrevious = hunk.new_start - (hunk.new_count ? 1 : 0);
  return windows.map(({ start, end }) => {
    for (; offset < start; offset++) {
      oldPrevious = hunk.lines[offset].old_line ?? oldPrevious;
      newPrevious = hunk.lines[offset].new_line ?? newPrevious;
    }
    const lines = hunk.lines.slice(start, end);
    const old = lines.flatMap(({ old_line }) => (old_line === null ? [] : [old_line]));
    const next = lines.flatMap(({ new_line }) => (new_line === null ? [] : [new_line]));
    return {
      old_start: old[0] ?? oldPrevious,
      old_count: old.length,
      new_start: next[0] ?? newPrevious,
      new_count: next.length,
      lines,
    };
  });
}

/** Parse the selected file's patch without publishing its headers or any unredacted text. */
export function patchBody(output: string, file: ChangedFile): PatchBody {
  if (!output) return { hunks: [], truncated: false };
  if (!output.endsWith("\n")) return invalidPatch();
  const oldPath = file.old_path ?? file.path;
  const header = "diff --git " + patchPath("a/", oldPath) + " " + patchPath("b/", file.path);
  const hunks: Hunk[] = [];
  let current: Hunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let headers = 0;
  for (const line of output.slice(0, -1).split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (line !== header || ++headers > (file.status === "T" ? 2 : 1)) return invalidPatch();
      if (current) finishHunk(current);
      current = undefined;
      continue;
    }
    if (!headers && file.status === "U" && line === "* Unmerged path " + file.path) continue;
    if (!headers) return invalidPatch();
    const range = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/.exec(line);
    if (range) {
      if (current) finishHunk(current);
      oldLine = Number(range[1]);
      newLine = Number(range[3]);
      current = {
        old_start: oldLine,
        old_count: Number(range[2] ?? 1),
        new_start: newLine,
        new_count: Number(range[4] ?? 1),
        lines: [],
      };
      if (![oldLine, newLine, current.old_count, current.new_count].every(Number.isSafeInteger))
        return invalidPatch();
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    const text = line.slice(1);
    switch (line[0]) {
      case " ":
        current.lines.push({ type: "context", old_line: oldLine++, new_line: newLine++, text });
        break;
      case "-":
        current.lines.push({ type: "delete", old_line: oldLine++, new_line: null, text });
        break;
      case "+":
        current.lines.push({ type: "add", old_line: null, new_line: newLine++, text });
        break;
      case "\\":
        if (
          line !== "\\ No newline at end of file" ||
          !current.lines.length ||
          current.lines.at(-1)?.type === "no-newline"
        )
          return invalidPatch();
        current.lines.push({ type: "no-newline", old_line: null, new_line: null, text: line });
        break;
      default:
        return invalidPatch();
    }
  }
  if (current) finishHunk(current);
  const trimmed = hunks.flatMap(trimHunk);
  let bytes = 0;
  let lines = 0;
  for (const hunk of trimmed) {
    bytes += Buffer.byteLength(
      `@@ -${hunk.old_start},${hunk.old_count} +${hunk.new_start},${hunk.new_count} @@\n`,
    );
    lines += hunk.lines.length;
    for (const line of hunk.lines) bytes += Buffer.byteLength(line.text) + 2;
  }
  if (bytes > patchLimit || lines > 5000) return { hunks: [], truncated: true };
  return { hunks: trimmed, truncated: false };
}
