import { lstatSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { isPathWithin, realpathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { sha256Hex } from "../../shared/hash";
import { memoryText } from "./memory-text";
import type { TaskSpecState } from "../base/types";

const specLimit = 256 * 1024;

/** Extract the document title and invariant labels while skipping fenced examples. */
function specHeadings(text: string) {
  let title: string | null = null;
  let fence: string | undefined;
  const invariants: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1];
      else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$/.exec(line);
    if (heading?.[1] === "#" && title === null) title = memoryText(heading[2]);
    const content = heading?.[2] ?? /^ {0,3}(?:[-+*]|\d+[.)])[ \t]+(.+)$/.exec(line)?.[1];
    if (content && /^(?:\*\*|__|`)?INV[-_ ]?\d+\b/iu.test(content)) {
      const invariant = memoryText(content);
      if (invariant) invariants.push(invariant);
    }
  }
  return { title, invariants };
}

type SpecReason =
  | "not_frozen"
  | "amended"
  | "no_ssot"
  | "missing"
  | "drift"
  | "too_large"
  | "outside_workbench"
  | "not_regular_file"
  | "unreadable";

interface MemorySpec
  extends Pick<TaskSpecState, "ssot_confirmed" | "ssot_confirmed_seq" | "ssot_confirmed_sha256"> {
  state: TaskSpecState["state"];
  freeze_seq: number | null;
  amend_seq: number | null;
  spec_dir: string | null;
  addendum: string | null;
  review_floor_seq: TaskSpecState["review_floor_seq"];
  reason: SpecReason | null;
  title: string | null;
  invariants: string[];
}

/** Read only the digest-matched SSOT in the active freeze, retaining metadata when its text cannot be used. */
export function memorySpec(root: string, spec: TaskSpecState): MemorySpec {
  const directory = spec.spec_dir ?? join(".workbench", "specs", spec.task_id);
  const result: MemorySpec = {
    state: spec.state,
    ssot_confirmed: spec.ssot_confirmed,
    ssot_confirmed_seq: spec.ssot_confirmed_seq,
    ssot_confirmed_sha256: spec.ssot_confirmed_sha256,
    freeze_seq: spec.freeze_seq,
    amend_seq: spec.amend_seq,
    spec_dir: spec.state === "NONE" ? null : memoryText(directory),
    addendum: memoryText(spec.files?.addendum),
    review_floor_seq: spec.review_floor_seq,
    reason: null,
    title: null,
    invariants: [],
  };
  const unavailable = (reason: SpecReason): MemorySpec => ({ ...result, reason });
  if (spec.state === "NONE") return unavailable("not_frozen");
  if (spec.state === "AMENDED") return unavailable("amended");
  const digest = spec.hashes?.ssot;
  if (!digest) return unavailable("no_ssot");

  try {
    const physicalRoot = realpathSync.native(root);
    const supplied = isAbsolute(directory) ? directory : physicalRoot + sep + directory;
    if (!isPathWithin(physicalRoot, resolve(supplied))) return unavailable("outside_workbench");
    const realDir = realpathWithin(physicalRoot, supplied, { includeRoot: false });
    if (!realDir) return unavailable("outside_workbench");
    const filename = join(realDir, "ssot.md");
    const file = realpathWithin(realDir, filename, { includeRoot: false });
    if (!file || !isPathWithin(physicalRoot, file)) return unavailable("outside_workbench");
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile()) return unavailable("not_regular_file");
    if (before.size > specLimit) return unavailable("too_large");

    return withBoundRegularFile(file, before, (fd, opened) => {
      // The descriptor must still identify a regular file at the checked in-root path.
      if (
        realpathWithin(physicalRoot, supplied, { includeRoot: false }) !== realDir ||
        realpathWithin(physicalRoot, file, { includeRoot: false }) !== file ||
        realpathWithin(realDir, filename, { includeRoot: false }) !== file
      )
        return unavailable("outside_workbench");
      const current = lstatSync(file, { bigint: true });
      if (current.dev !== opened.dev || current.ino !== opened.ino) return unavailable("unreadable");
      if (opened.size > specLimit) return unavailable("too_large");
      const bytes = Buffer.alloc(specLimit + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = readSync(fd, bytes, size, bytes.length - size, null);
        if (count === 0) break;
        size += count;
      }
      if (size > specLimit) return unavailable("too_large");
      const body = bytes.subarray(0, size);
      if (sha256Hex(body) !== digest) return unavailable("drift");
      return { ...result, ...specHeadings(body.toString("utf8")) };
    });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unavailable(code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable");
  }
}
