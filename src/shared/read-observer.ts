import * as fs from "node:fs";

export type ReadKind = "entry" | "content" | "bound-content" | "directory" | "executable";
type ProgramOptions = { cwd?: string; PATH?: string };
type ReadObserver = {
  path: (path: string, kind: ReadKind) => void;
  program: (name: string, options: ProgramOptions, selected: string | null) => void;
  incomplete: () => void;
};

let current: ReadObserver | undefined;

/** Observe filesystem and program resolution in one synchronous projection. */
export function withReadObserver<T>(observer: ReadObserver, read: () => T): T {
  const previous = current;
  current = observer;
  try {
    return read();
  } finally {
    current = previous;
  }
}

/** Retain the underlying path dependencies of a calculation that may be reused in this read. */
export function captureReadPaths<T>(read: () => T): { value: T; paths: [string, ReadKind][] } {
  const paths: [string, ReadKind][] = [];
  const observer = current;
  if (!observer) return { value: read(), paths };
  const value = withReadObserver(
    {
      ...observer,
      path(path, kind) {
        paths.push([path, kind]);
        observer.path(path, kind);
      },
    },
    read,
  );
  return { value, paths };
}

/** Record a filesystem dependency before a caller inspects or reads it. */
export function observePath(path: string, kind: ReadKind = "entry"): void {
  current?.path(path, kind);
}

/** Keep a transiently failed operation out of the reusable read results. */
export function incompleteRead(): void {
  current?.incomplete();
}

/** Resolve a command through the existing executable search, including misses. */
export function resolveProgram(name: string, options: ProgramOptions): string | null {
  const selected = Bun.which(name, options);
  current?.program(name, options, selected);
  return selected;
}

/** Track the selected process executable only within an observed read. */
export function observeProgram(name: string, options: ProgramOptions): void {
  if (current) resolveProgram(name, options);
}

export const accessSync: typeof fs.accessSync = (path, mode) => {
  if (typeof path === "string") observePath(path);
  fs.accessSync(path, mode);
};

export const existsSync: typeof fs.existsSync = (path) => {
  if (typeof path === "string") observePath(path);
  return fs.existsSync(path);
};

function readFile(
  path: fs.PathOrFileDescriptor,
  options: Parameters<typeof fs.readFileSync>[1] | undefined,
  kind: "content" | "executable",
) {
  if (typeof path === "string") observePath(path, kind);
  try {
    return Reflect.apply(fs.readFileSync, fs, [path, options]);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") incompleteRead();
    throw error;
  }
}

export const readFileSync = ((
  path: fs.PathOrFileDescriptor,
  options?: Parameters<typeof fs.readFileSync>[1],
) => readFile(path, options, "content")) as typeof fs.readFileSync;

/** Read the full bytes of an already resolved executable while observing its file version. */
export function readExecutableSync(path: string): Buffer {
  return readFile(path, undefined, "executable") as Buffer;
}

export const readdirSync = ((path, options) => {
  if (typeof path === "string") observePath(path, "directory");
  return Reflect.apply(fs.readdirSync, fs, [path, options]);
}) as typeof fs.readdirSync;

export const statSync = ((path, options) => {
  if (typeof path === "string") observePath(path);
  return fs.statSync(path, options);
}) as typeof fs.statSync;

export const lstatSync = ((path, options) => {
  if (typeof path === "string") observePath(path);
  return fs.lstatSync(path, options);
}) as typeof fs.lstatSync;

function observedRealpath(read: typeof fs.realpathSync.native): typeof fs.realpathSync.native {
  return (path, options) => {
    if (typeof path === "string") observePath(path);
    return Reflect.apply(read, fs, [path, options]);
  };
}

export const realpathSync = Object.assign(observedRealpath(fs.realpathSync), {
  native: observedRealpath(fs.realpathSync.native),
}) as typeof fs.realpathSync;
