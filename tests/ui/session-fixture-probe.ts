import fs from "node:fs";
import { dirname, join } from "node:path";

export * from "node:fs";

type Read = { path: string; position: number; requested: number; bytes: number };
type Entry = { path: string; operation: string };
export type FileProbe = {
  reads: Read[];
  entries: Entry[];
  largestBuffer: number;
  watchPaths: string[];
  activeTimers: number;
  scheduledTimers: number;
};

const roots = [
  process.env.FORGE_CODEX_SESSIONS_DIR,
  process.env.CODEX_HOME,
  process.env.HOME && join(process.env.HOME, ".codex"),
].flatMap((path) => (path ? [path, join(path, "..", "archived_sessions")] : []));
const overrideParent = process.env.FORGE_CODEX_SESSIONS_DIR && dirname(process.env.FORGE_CODEX_SESSIONS_DIR);

const monitored = (path: unknown): path is string =>
  typeof path === "string" && roots.some((root) => path === root || path.startsWith(root + "/"));
const opened = new Map<number, { path: string; offset: number }>();
let reads: Read[] = [];
let entries: Entry[] = [];
let largestBuffer = 0;
const watchers = new Map<fs.FSWatcher, string>();
const timers = new Set<ReturnType<typeof setTimeout>>();
let scheduledTimers = 0;

export function takeProbe(): FileProbe {
  const result = {
    reads,
    entries,
    largestBuffer,
    watchPaths: [...watchers.values()].sort(),
    activeTimers: timers.size,
    scheduledTimers,
  };
  reads = [];
  entries = [];
  largestBuffer = 0;
  scheduledTimers = 0;
  return result;
}

export const watch = ((...args: Parameters<typeof fs.watch>) => {
  const handle = fs.watch(...args);
  const path = args[0];
  if (path === overrideParent || monitored(path)) {
    watchers.set(handle, path);
    const close = handle.close.bind(handle);
    handle.close = () => {
      watchers.delete(handle);
      return close();
    };
  }
  return handle;
}) as typeof fs.watch;

/** Track timers in the session observer only, retaining their real event-loop scheduling. */
export function observerSetTimeout(callback: () => void, delay?: number) {
  const timer = setTimeout(() => {
    timers.delete(timer);
    callback();
  }, delay);
  timers.add(timer);
  scheduledTimers++;
  return timer;
}

export function observerClearTimeout(timer?: ReturnType<typeof setTimeout>) {
  if (timer !== undefined) timers.delete(timer);
  clearTimeout(timer);
}

function note(path: unknown, operation: string) {
  if (monitored(path)) entries.push({ path, operation });
}

export const openSync: typeof fs.openSync = (path, flags, mode) => {
  note(path, "open");
  const fd = fs.openSync(path, flags, mode);
  if (monitored(path)) opened.set(fd, { path, offset: 0 });
  return fd;
};

export const closeSync: typeof fs.closeSync = (fd) => {
  opened.delete(fd);
  return fs.closeSync(fd);
};

export const lstatSync = Object.assign((...args: Parameters<typeof fs.lstatSync>) => {
  note(args[0], "lstat");
  return fs.lstatSync(...args);
}, fs.lstatSync) as typeof fs.lstatSync;

export const opendirSync: typeof fs.opendirSync = (path, options) => {
  note(path, "opendir");
  return fs.opendirSync(path, options);
};

export const readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
  note(args[0], "readdir");
  return fs.readdirSync(...args);
}) as typeof fs.readdirSync;

export const readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
  note(typeof args[0] === "number" ? opened.get(args[0])?.path : args[0], "readFile");
  return Reflect.apply(fs.readFileSync, fs, args);
}) as typeof fs.readFileSync;

export const readSync = ((...args: [number, NodeJS.ArrayBufferView, number, number, number | null]) => {
  const [fd, , , requested, position] = args;
  const bytes = fs.readSync(...args);
  const file = opened.get(fd);
  if (file) {
    reads.push({ path: file.path, requested, position: position ?? file.offset, bytes });
    if (position === null) file.offset += bytes;
  }
  return bytes;
}) as typeof fs.readSync;

/** Track contiguous scanner allocations in the isolated, instrumented UI source modules. */
export const probeBuffer = new Proxy(Buffer, {
  get(target, key, receiver) {
    const member = Reflect.get(target, key, receiver);
    if (key !== "alloc" && key !== "allocUnsafe" && key !== "concat" && key !== "from") return member;
    return (...args: unknown[]) => {
      const result = Reflect.apply(member, target, args) as Buffer;
      largestBuffer = Math.max(largestBuffer, result.byteLength);
      return result;
    };
  },
});
