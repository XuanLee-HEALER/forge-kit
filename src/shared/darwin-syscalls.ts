import { dlopen, read, type FFIFunction } from "bun:ffi";

/** Load selected Darwin symbols lazily; the caller owns caching and failure translation. */
export function loadDarwinSymbols<Fns extends Record<string, FFIFunction>>(symbols: Fns) {
  if (process.platform !== "darwin") throw new Error("Darwin system calls are unavailable on this platform");
  return dlopen("/usr/lib/libSystem.B.dylib", symbols).symbols;
}

/** Obtain the current thread's errno address for descriptor-relative filesystem calls. */
export function darwinErrnoReader(): () => number {
  const { __error } = loadDarwinSymbols({ __error: { returns: "ptr", args: [] } });
  const address = __error();
  if (!address) throw new Error("Cannot obtain filesystem error state");
  return () => read.i32(address);
}
