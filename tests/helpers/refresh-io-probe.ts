import { Database as NativeDatabase } from "bun:sqlite";
import {
  appendFileSync,
  closeSync as nativeClose,
  existsSync,
  lstatSync as nativeStat,
  openSync as nativeOpen,
  readSync as nativeRead,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, join } from "node:path";

export * from "node:fs";

const root = process.env.FORGE_FIXTURE_REFRESH_PROBE!;
const kind = process.env.FORGE_FIXTURE_REFRESH_KIND ?? "foreground";
const files = new Map<number, string>();
const bytes = new Map<string, number>();
const clock = Date.now;
let observedRead = false;
let observedStat = false;
let expireHookBudget = false;

export function observe(event: string, data: object = {}) {
  appendFileSync(
    join(root, "observations.jsonl"),
    JSON.stringify({ event, kind, pid: process.pid, ...data }) + "\n",
  );
}

export function enabled(flag: string) {
  return existsSync(join(root, flag));
}

const rollout = (path: unknown): path is string =>
  typeof path === "string" &&
  path.includes(root) &&
  path.endsWith(".jsonl") &&
  basename(path).startsWith("rollout-");

export const lstatSync: typeof nativeStat = ((path, ...args) => {
  const stat = Reflect.apply(nativeStat, null, [path, ...args]);
  if (rollout(path) && stat && !observedStat) {
    observedStat = true;
    observe("metadata");
    expireHookBudget = kind === "hook" && enabled("expire-hook-inner");
    // Let the actual parent timeout interrupt a child after a real metadata read.
    if ((kind === "hook" && enabled("expire-hook")) || (kind === "sync" && enabled("timeout-sync"))) {
      Bun.sleepSync(1000);
    }
  }
  return stat;
}) as typeof nativeStat;

export const openSync: typeof nativeOpen = (path, ...args) => {
  const fd = nativeOpen(path, ...args);
  if (rollout(path)) files.set(fd, path);
  return fd;
};

export const closeSync: typeof nativeClose = (fd) => {
  files.delete(fd);
  nativeClose(fd);
};

export const readSync: typeof nativeRead = ((fd, ...args) => {
  const path = files.get(fd);
  if (path && !observedRead) {
    observedRead = true;
    observe("read");
    if (kind === "background") {
      const deadline = clock() + 12_000;
      while (enabled("hold-background") && clock() < deadline) Bun.sleepSync(10);
      if (enabled("expire-background")) Date.now = () => clock() + 16_000;
    }
  }
  const count: number = Reflect.apply(nativeRead, null, [fd, ...args]);
  if (path) bytes.set(path, (bytes.get(path) ?? 0) + count);
  return count;
}) as typeof nativeRead;

export class Database extends NativeDatabase {
  constructor(path?: string, options?: ConstructorParameters<typeof NativeDatabase>[1]) {
    if (path?.endsWith("/ledger.sqlite")) observe("database", { options });
    super(path, options);
  }
}

process.on("exit", () => observe("exit", { bytes: Object.fromEntries(bytes) }));
export const spawnHook: typeof spawnSync = ((command, args, options) => {
  if (!Array.isArray(args) || !args.includes("--refresh-audits")) return spawnSync(command, args, options);
  observe("hook-launch", { timeout: options?.timeout });
  const result = spawnSync(command, args, {
    ...options,
    env: { ...process.env, ...options?.env, FORGE_FIXTURE_REFRESH_KIND: "hook" },
  });
  observe("hook-result", {
    child: result.pid,
    error: result.error && "code" in result.error ? result.error.code : undefined,
    signal: result.signal,
    status: result.status,
  });
  return result;
}) as typeof spawnSync;

// Advance only the inner budget clock after a real metadata read.
export const refreshBudgetClock = { now: () => Date.now() + (expireHookBudget ? 225 : 0) };

// Only the UI launch decision uses this clock. Report collection can still select candidates.
export const uiRefreshClock = { now: () => clock() + (enabled("expire-ui-before-launch") ? 300 : 0) };
