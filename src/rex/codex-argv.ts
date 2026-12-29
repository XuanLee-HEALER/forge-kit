import { basename } from "node:path";
import { loadDarwinSymbols } from "../shared/darwin-syscalls";

const MAX_ARGUMENT_BYTES = 16 * 1024 * 1024;
const CTL_KERN = 1;
const KERN_ARGMAX = 8;
const KERN_PROCARGS2 = 49;
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Match the supported Codex executable names without splitting path whitespace. */
export function codexExecutable(command: string): boolean {
  return /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/.test(basename(command));
}

type CodexArgv = string[] & { daemonPath?: boolean };

function loadSysctl() {
  return loadDarwinSymbols({
    sysctl: { args: ["ptr", "u32", "ptr", "ptr", "ptr", "u64"], returns: "i32" },
  }).sysctl;
}

let loaded: ReturnType<typeof loadSysctl> | undefined;

/** Read only a single Codex PID's argv; never decode the trailing environment. */
export function readCodexArgv(pid: number): CodexArgv | null {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fff_ffff || process.platform !== "darwin") {
    return null;
  }
  let buffer: Uint8Array | undefined;
  try {
    const sysctl = (loaded ??= loadSysctl());
    const argmax = new Int32Array(1);
    const size = new BigUint64Array([4n]);
    if (sysctl(new Int32Array([CTL_KERN, KERN_ARGMAX]), 2, argmax, size, null, 0n) !== 0 || size[0] !== 4n) {
      return null;
    }
    if (argmax[0] <= 4 || argmax[0] > MAX_ARGUMENT_BYTES) return null;
    buffer = new Uint8Array(argmax[0]);
    size[0] = BigInt(buffer.length);
    if (sysctl(new Int32Array([CTL_KERN, KERN_PROCARGS2, pid]), 3, buffer, size, null, 0n) !== 0) {
      return null;
    }
    if (size[0] <= 4n || size[0] > BigInt(buffer.length)) return null;
    const bytes = buffer.subarray(0, Number(size[0]));
    const argc = new Int32Array(bytes.buffer, bytes.byteOffset, 1)[0];
    if (argc <= 0 || argc >= bytes.length - 4) return null;
    const pathEnd = bytes.indexOf(0, 4);
    if (pathEnd <= 4) return null;
    const executable = decoder.decode(bytes.subarray(4, pathEnd));
    if (!executable.startsWith("/") || !codexExecutable(executable)) return null;
    let start = pathEnd + 1;
    while (start < bytes.length && bytes[start] === 0) start++;
    const argv: CodexArgv = [];
    for (let i = 0; i < argc; i++) {
      const end = bytes.indexOf(0, start);
      if (end < 0) return null;
      argv.push(decoder.decode(bytes.subarray(start, end)));
      start = end + 1;
    }
    if (!argv[0] || !codexExecutable(argv[0])) return null;
    argv.daemonPath = executable.includes("app-server-daemon");
    return argv;
  } catch {
    return null;
  } finally {
    buffer?.fill(0);
  }
}
