import { opendirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { isPathWithin } from "../../shared/fs-safe";
import { sha256Hex } from "../../shared/hash";
import { sessionMeta, type SessionFile } from "../../audit/rollout/rollout-files";
import { object, timestamp } from "../../audit/rollout/rollout-record";
import { publicSessionId, type SessionEvidence, taskWindow } from "./scope";
import {
  bindSessionFile,
  type BoundSessionFile,
  lineBudget,
  physicalDirectories,
  scanSessionLines,
  sessionDirectories,
  withSessionFile,
} from "./session-file";
import { invalidateStatistics } from "./statistics";

type Note = (warning: string) => void;
export type Capture = { file: BoundSessionFile; meta: SessionFile & { id: string }; headerDigest: string };
export type Discovery = { captures: Capture[]; directories: string[]; limited: boolean };
const headers = new Map<string, Capture>();
const invalidationListeners = new Set<(path: string) => void>();
const fileLimit = 64;
const directoryLimit = 256;
const day = 24 * 60 * 60 * 1000;
const maxMetadata = 1024;

/** Reconcile observers when another request proves that a previously bound file changed. */
export function onCaptureInvalidated(listener: (path: string) => void) {
  invalidationListeners.add(listener);
  return () => invalidationListeners.delete(listener);
}

function forgetCapture(path: string) {
  headers.delete(path);
  invalidateStatistics(path);
  for (const listener of invalidationListeners) listener(path);
}

function sameFile(a: BoundSessionFile, b: BoundSessionFile) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.chain.length === b.chain.length &&
    a.chain.every((dir, index) => dir.dev === b.chain[index].dev && dir.ino === b.chain[index].ino)
  );
}

/** Compare the physical file and attested header while allowing append-only growth. */
export function sameCapture(prior: Capture, next: Capture) {
  return (
    sameFile(prior.file, next.file) &&
    next.file.size >= prior.file.size &&
    prior.headerDigest === next.headerDigest
  );
}

function rememberCapture(capture: Capture) {
  const path = capture.file.path;
  headers.delete(path);
  if (headers.size >= fileLimit) headers.delete(headers.keys().next().value!);
  headers.set(path, capture);
}

/** Read and attest only the initial capture header, never using names as evidence. */
function capture(root: string, path: string, note: Note, fresh = false, fallback?: Capture): Capture | null {
  const prior = headers.get(path) ?? fallback;
  try {
    const file = bindSessionFile(root, path);
    if (!file) {
      if (prior) forgetCapture(path);
      return null;
    }
    const replaced = prior && (!sameFile(prior.file, file) || file.size < prior.file.size);
    if (replaced) forgetCapture(path);
    if (
      prior &&
      !replaced &&
      (file.size > prior.file.size ||
        (file.size === prior.file.size &&
          file.mtime === prior.file.mtime &&
          file.ctime === prior.file.ctime)) &&
      !fresh
    ) {
      const updated = { ...prior, file };
      rememberCapture(updated);
      return updated;
    }
    let found: Capture | null = null;
    withSessionFile(file, (fd, size) =>
      scanSessionLines(fd, 0, Math.min(size, lineBudget + 1), 1, ({ text, line }) => {
        if (line > 128) return false;
        if (text === null || !text.trim()) return;
        let raw: Record<string, unknown>;
        try {
          raw = object(JSON.parse(text));
        } catch {
          return;
        }
        if (raw.type !== "session_meta") return;
        const payload = object(raw.payload);
        const parsed = sessionMeta(payload, path, timestamp(raw.timestamp ?? raw.ts));
        if (publicSessionId(parsed.id) && !Object.hasOwn(payload, "encrypted_content")) {
          // Comparing every explicit source of a parent catches conflicting spellings in one header.
          const source = object(payload.source);
          const subagent = object(source.subagent);
          const parentValues = [
            payload.parent_thread_id,
            object(subagent.thread_spawn).parent_thread_id,
            subagent.parent_thread_id,
            source.parent_thread_id,
            object(payload.thread_source).parent_thread_id,
          ].filter((item): item is string => typeof item === "string" && item.length > 0);
          if (new Set(parentValues).size > 1) {
            note("Conflicting rollout parent threads.");
            parsed.parent = "!conflicting";
          }
          const alias = typeof payload.session_id === "string" ? payload.session_id : null;
          found = {
            file,
            headerDigest: sha256Hex(text),
            meta: {
              ...parsed,
              id: parsed.id,
              alias: publicSessionId(alias) ? alias : null,
              parent:
                parsed.parent && parsed.parent.length <= 256 ? parsed.parent : parsed.parent && "!invalid",
              roles: parsed.roles.map((role) => (role && role.length <= maxMetadata ? role : null)),
            },
          };
        }
        return false;
      }),
    );
    if (prior && !replaced && (!found || !sameCapture(prior, found))) forgetCapture(path);
    if (found) rememberCapture(found);
    return found;
  } catch {
    note("A session file or directory could not be safely read.");
    return null;
  }
}

function matchesDate(root: string, path: string, start: number, end: number): boolean {
  const segments = path.slice(root.length + 1).split("/");
  if (!/^\d{4}$/.test(segments[0])) return true;
  if (
    segments.length > 3 ||
    (segments[1] && !/^\d{2}$/.test(segments[1])) ||
    (segments[2] && !/^\d{2}$/.test(segments[2]))
  )
    return true;
  const year = Number(segments[0]);
  const month = segments[1] ? Number(segments[1]) - 1 : 0;
  const date = segments[2] ? Number(segments[2]) : 1;
  const from = Date.UTC(year, month, date);
  const until = segments[2] ? from + day : segments[1] ? Date.UTC(year, month + 1) : Date.UTC(year + 1, 0);
  // Codex directory dates follow local time, while the task window uses UTC.
  return from <= end + day && until >= start - day;
}

const candidateLimit = 4096;

/** Find candidate dates encoded in trustworthy anchor IDs; only rollout metadata grants access. */
function anchorDates(ids: string[]) {
  const dates: number[] = [];
  for (const id of ids) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) continue;
    dates.push(Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16));
  }
  return dates;
}

/** Discover candidates within relevant dates, or refresh only a changed path in an existing observation. */
export function discoverSessions(
  evidence: SessionEvidence,
  asOf: number,
  note: Note,
  refresh?: { path: string; previous: Discovery },
  arm?: (directories: string[]) => void,
): Discovery {
  const roots = [...new Set(sessionDirectories())];
  const { start, end } = taskWindow(evidence.task, asOf);
  const captures = new Map<string, Capture>();
  const directories = new Set<string>();
  const names = evidence.anchors;
  const dates = anchorDates(names);
  const inWindow = (root: string, path: string) =>
    path === root ||
    matchesDate(root, path, start, end) ||
    dates.some((date) => matchesDate(root, path, date, date));
  let limited = refresh?.previous.limited ?? false;
  const watch = (path: string) => {
    if (directories.size >= directoryLimit || directories.has(path)) return;
    directories.add(path);
    arm?.([...directories]);
  };
  const addFile = (root: string, path: string) => {
    if (captures.has(path)) return;
    if (captures.size >= candidateLimit) {
      limited = true;
      return;
    }
    const result = capture(root, path, note);
    if (result) captures.set(path, result);
  };
  function walk(root: string, initial: string, older: boolean) {
    const pending = [initial];
    while (pending.length) {
      const path = pending.pop()!;
      try {
        if (!physicalDirectories(path)) continue;
        const related = inWindow(root, path);
        if (!related && !older) continue;
        if (related) watch(path);
        const dir = opendirSync(path);
        try {
          for (let item = dir.readSync(); item; item = dir.readSync()) {
            const child = join(path, item.name);
            if (item.isDirectory()) pending.push(child);
            else if (item.isSymbolicLink() && related)
              note("A session file or directory could not be safely read.");
            else if (item.isFile() && extname(item.name) === ".jsonl") addFile(root, child);
          }
        } finally {
          dir.closeSync();
        }
      } catch {
        note("A session file or directory could not be safely read.");
      }
    }
  }

  function watchParent(root: string) {
    let parent = dirname(root);
    try {
      while (parent !== dirname(parent) && !physicalDirectories(parent)) parent = dirname(parent);
      if (physicalDirectories(parent) && parent !== dirname(parent)) watch(parent);
    } catch {
      note("A session file or directory could not be safely read.");
    }
  }
  if (refresh) {
    const { path, previous } = refresh;
    for (const prior of previous.captures)
      if (!isPathWithin(path, prior.file.path)) captures.set(prior.file.path, prior);
    for (const prior of previous.directories) if (!isPathWithin(path, prior)) directories.add(prior);
    arm?.([...directories]);
    for (const root of roots) {
      if (isPathWithin(path, root)) {
        watchParent(root);
        walk(root, root, false);
      } else if (isPathWithin(root, path)) {
        if (extname(path) === ".jsonl") addFile(root, path);
        else walk(root, path, previous.directories.includes(path));
      }
    }
  } else {
    for (const root of roots) {
      watchParent(root);
      walk(root, root, false);
    }
    const observed = new Set([...captures.values()].map(({ meta }) => meta.id));
    const missing =
      names.some((id) => !observed.has(id)) ||
      [...captures.values()].some(
        ({ meta }) => meta.parent && publicSessionId(meta.parent) && !observed.has(meta.parent),
      );
    if (missing) {
      for (const root of roots) walk(root, root, true);
    }
  }

  for (const { meta, file } of captures.values())
    if (names.includes(meta.id) || (meta.alias && names.includes(meta.alias))) watch(dirname(file.path));
  if (limited) note("The session discovery limit was reached.");
  return { captures: [...captures.values()], directories: [...directories].sort(), limited };
}

/** Locate only exact bare, rollout, or timestamp-prefixed Codex names and verify the requested ID. */
export function discoverArchivedSession(id: string, note: Note): Capture[] {
  const matches: Capture[] = [];
  const requested = `${id}.jsonl`;
  let candidates = 0;
  for (const root of new Set(sessionDirectories())) {
    const pending = [root];
    while (pending.length) {
      const path = pending.pop()!;
      try {
        if (!physicalDirectories(path)) continue;
        const dir = opendirSync(path);
        try {
          for (let item = dir.readSync(); item; item = dir.readSync()) {
            const child = join(path, item.name);
            if (item.isDirectory()) pending.push(child);
            else if (item.isFile()) {
              const name = item.name.replace(/^rollout-(?:\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-)?/, "");
              if (item.name !== requested && name !== requested) continue;
              if (++candidates > candidateLimit) {
                note("The session discovery limit was reached.");
                return [];
              }
              const found = capture(root, child, note, true);
              if (found?.meta.id === id) matches.push(found);
            }
          }
        } finally {
          dir.closeSync();
        }
      } catch {
        note("A session file or directory could not be safely read.");
      }
    }
  }
  return matches;
}

/** Revalidate the chosen file's exact metadata rather than reopening all other candidates. */
export function revalidateCapture(chosen: Capture, note: Note): Capture | null {
  const root = sessionDirectories().find((directory) => isPathWithin(directory, chosen.file.path));
  return root ? capture(root, chosen.file.path, note, true, chosen) : null;
}
