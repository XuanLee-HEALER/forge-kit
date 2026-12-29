import { readSync } from "node:fs";
import { join } from "node:path";
import { validArchiveSessionFields } from "../../ledger/archive-schema/cost-summary";
import { object } from "../../rollout/rollout-record";
import { validAuditTask } from "../../ledger/archive/files-path-read";
import { publicSessionId } from "./scope";
import { bindSessionFile, readBlock, SessionFileChanged, withSessionFile } from "./session-file";

const budget = 1024 * 1024;
type Summary = {
  sessions: Record<string, unknown>[];
  shared: boolean | null;
  overlaps: string[];
  limited: boolean;
};

/** Traverse the summary JSON by byte offset and allocate only the selected fields and session nodes. */
function extractSummary(fd: number, size: number, taskId: string, requested?: string): Summary {
  const buffer = Buffer.allocUnsafe(readBlock);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  let position = 0;
  let start = 0;
  let end = 0;
  const bad = () => {
    throw new SessionFileChanged();
  };
  const peek = () => {
    if (position >= size) return -1;
    if (position >= end) {
      start = position;
      end = start + readSync(fd, buffer, 0, Math.min(buffer.length, size - start), start);
      if (end <= start) bad();
      utf8.decode(buffer.subarray(0, end - start), { stream: true });
    }
    return buffer[position - start];
  };
  const space = () => {
    while ([9, 10, 13, 32].includes(peek())) position++;
  };
  const take = (code: number) => {
    space();
    if (peek() !== code) return false;
    position++;
    return true;
  };
  const require = (code: number) => {
    if (!take(code)) bad();
  };
  const stringEnd = () => {
    require(34);
    for (let code = peek(); code !== -1; code = peek()) {
      position++;
      if (code === 34) return;
      if (code < 32) bad();
      if (code !== 92) continue;
      const escaped = peek();
      position++;
      if (escaped === 117) {
        for (let index = 0; index < 4; index++) {
          const digit = peek();
          if (
            !((digit >= 48 && digit <= 57) || (digit >= 65 && digit <= 70) || (digit >= 97 && digit <= 102))
          )
            bad();
          position++;
        }
      } else if (![34, 47, 92, 98, 102, 110, 114, 116].includes(escaped)) bad();
    }
    bad();
  };
  const decode = (from: number, limit: number) => {
    const length = position - from;
    if (length > limit) return undefined;
    if (from >= start && position <= end)
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(from - start, position - start)),
      ) as unknown;
    const bytes = Buffer.allocUnsafe(length);
    for (let offset = 0; offset < length; ) {
      const count = readSync(fd, bytes, offset, length - offset, from + offset);
      if (!count) bad();
      offset += count;
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  };

  function skip(depth = 0) {
    if (depth > 64) bad();
    space();
    const code = peek();
    if (code === 34) return stringEnd();
    if (take(123)) {
      if (take(125)) return;
      do {
        stringEnd();
        require(58);
        skip(depth + 1);
      } while (take(44));
      return require(125);
    }
    if (take(91)) {
      if (take(93)) return;
      do {
        skip(depth + 1);
      } while (take(44));
      return require(93);
    }
    const from = position;
    while (peek() !== -1 && ![9, 10, 13, 32, 44, 93, 125].includes(peek())) position++;
    if (from === position || decode(from, 128) === undefined) bad();
  }

  const sessions: Summary["sessions"] = [];
  const topKeys = new Set<string>();
  const members = new Set<string>();
  let bytes = 0;
  let limited = false;
  let owner: unknown;
  let shared: boolean | null = null;
  const overlaps: string[] = [];
  require(123);
  if (!take(125)) {
    do {
      space();
      const from = position;
      stringEnd();
      const key = decode(from, 128);
      require(58);
      if (
        typeof key === "string" &&
        ["task_id", "sessions", "shared_session", "overlapping_tasks"].includes(key)
      ) {
        if (topKeys.has(key)) bad();
        topKeys.add(key);
      }
      if (key === "sessions") {
        require(91);
        if (take(93)) continue;
        do {
          space();
          const nodeStart = position;
          skip();
          const nodeBytes = position - nodeStart;
          const candidate = object(decode(nodeStart, 32 * 1024));
          if (!validArchiveSessionFields(candidate)) bad();
          if (!publicSessionId(candidate.session_id)) {
            if (nodeBytes > 32 * 1024) limited = true;
            continue;
          }
          if (requested && requested !== candidate.session_id) continue;
          if (members.has(candidate.session_id)) bad();
          if (bytes + nodeBytes > budget) {
            limited = true;
            continue;
          }
          bytes += nodeBytes;
          members.add(candidate.session_id);
          sessions.push(candidate);
        } while (take(44));
        require(93);
      } else if (key === "overlapping_tasks") {
        require(91);
        if (take(93)) continue;
        do {
          space();
          const contact = position;
          skip();
          const peer = decode(contact, 1024);
          if (typeof peer !== "string" || overlaps.length >= 4096) limited = true;
          else overlaps.push(peer);
        } while (take(44));
        require(93);
      } else {
        space();
        const value = position;
        skip();
        if (key === "task_id") owner = decode(value, 1024);
        if (key === "shared_session") {
          const flag = decode(value, 8);
          if (typeof flag === "boolean") shared = flag;
        }
      }
    } while (take(44));
    require(125);
  }
  space();
  if (owner !== taskId || position !== size) bad();
  utf8.decode();
  return { sessions, shared, overlaps, limited };
}

/** Read only the requested task's own physical summary and return fixed availability diagnostics. */
export function readSessionSummary(root: string, taskId: string, requested?: string) {
  const warnings: string[] = [];
  let summary: Summary | null = null;
  try {
    if (validAuditTask(taskId)) {
      const path = join(root, ".workbench", "audit", taskId, "summary.json");
      const file = bindSessionFile(root, path, true);
      if (file) summary = withSessionFile(file, (fd, size) => extractSummary(fd, size, taskId, requested));
    }
    if (!summary) warnings.push("The task audit summary is missing.");
    else if (!summary.sessions.length && !requested) warnings.push("The audit summary lists no sessions.");
    if (summary?.limited) warnings.push("The session list reached its size limit.");
  } catch {
    warnings.push("The task audit summary could not be safely read.");
  }
  return { summary, warnings };
}
