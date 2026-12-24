import * as native from "node:fs";
import { basename, dirname, join } from "node:path";

export * from "node:fs";

const probe = JSON.parse(process.env.COMMIT_POLICY_FIXTURE_IO!) as {
  targets: string[];
  log: string;
  fault?: "swap" | "open" | "read";
};
const watched = new Set(probe.targets.map((path) => basename(path)));
const descriptors = new Set<number>();
const matches = (path: unknown) => typeof path === "string" && watched.has(basename(path));

function record(event: string) {
  native.appendFileSync(probe.log, event + "\n");
}

function fail(operation: string): never {
  throw Object.assign(new Error("Synthetic " + operation + " failure"), { code: "EIO" });
}

function observePathCall<T extends (...args: never[]) => unknown>(call: T): T {
  return ((path, ...args) => {
    if (matches(path)) record("metadata");
    return Reflect.apply(call, null, [path, ...args]);
  }) as T;
}
export const statSync = observePathCall(native.statSync);
export const lstatSync = observePathCall(native.lstatSync);
export const realpathSync = Object.assign(observePathCall(native.realpathSync), {
  native: observePathCall(native.realpathSync.native),
});

export const openSync: typeof native.openSync = (path, ...args) => {
  if (!matches(path)) return native.openSync(path, ...args);
  record("open");
  if (probe.fault === "open") fail("open");
  if (probe.fault === "swap" && typeof path === "string") {
    // Both inodes exist before the rename, so the checked identity cannot survive the swap.
    native.renameSync(join(dirname(path), basename(path) + ".replacement"), path);
    record("swap");
  }
  const descriptor = native.openSync(path, ...args);
  descriptors.add(descriptor);
  return descriptor;
};

export const closeSync: typeof native.closeSync = (descriptor) => {
  descriptors.delete(descriptor);
  native.closeSync(descriptor);
};

function observeRead(input: unknown) {
  if ((typeof input === "number" && descriptors.has(input)) || matches(input)) {
    record("read");
    if (probe.fault === "read") fail("read");
  }
}

export const readSync: typeof native.readSync = ((descriptor, ...args) => {
  observeRead(descriptor);
  return Reflect.apply(native.readSync, null, [descriptor, ...args]);
}) as typeof native.readSync;

export const readFileSync: typeof native.readFileSync = ((
  path: Parameters<typeof native.readFileSync>[0],
  ...args: unknown[]
) => {
  observeRead(path);
  return Reflect.apply(native.readFileSync, null, [path, ...args]);
}) as typeof native.readFileSync;
