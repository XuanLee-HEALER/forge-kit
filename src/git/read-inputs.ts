import type { BigIntStats } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { relativePathWithin } from "../shared/fs-safe";
import type { GitRunResult } from "./git";

/** A fixed Git read diagnostic that can be shown for the affected task attachment. */
export class GitReadUnavailable extends Error {}

export function unavailable(message: string): never {
  throw new GitReadUnavailable(message);
}

export const catalogLimit = 8 * 1024 * 1024;
export const patchLimit = 200 * 1024;

/** Check a pathname as a Git literal relative to the selected checkout. */
export function changePath(path: string): boolean {
  return (
    !!path &&
    !/[\0\uFFFD]/.test(path) &&
    !/^(?:[/\\]|[A-Za-z]:[/\\])/.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")
  );
}

/** Resolve relative submodule or locked-test input to a strict descendant of its checkout. */
export function resolveRelativeGitPath(dir: string, path: string): string | null {
  const full = resolve(dir, path);
  return isAbsolute(path) || !relativePathWithin(dir, full) ? null : full;
}

/** Narrow bound repository access for Git conversion and ignore inputs. */
export interface BoundRead {
  repo(dir: string): { common: string; privateDir: string };
  track(path: string): BigIntStats | null;
  read(path: string): Buffer | null;
  trackSystem(path: string): { physical: string; stat: BigIntStats | null };
  inspect(dir: string, args: string[], options?: { maxBuffer?: number; stdin?: Uint8Array }): GitRunResult;
}
