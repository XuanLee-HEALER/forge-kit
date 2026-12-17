// Embedded in the CLI. This process supervises the sandbox with a bounded
// stdout buffer and passes the official log to the sandbox on its stdin.
import { spawn } from "node:child_process";
import type { Writable } from "node:stream";
import { verificationExecutable, type VerificationLaunch } from "../execution/verification-launch";

const path = "/usr/bin:/bin:/usr/sbin:/sbin";
const { parser, checkout, maxBytes, timeoutMs } = JSON.parse(process.env.FORGE_PARSER_JOB!) as {
  parser: { argv: string[]; cwd: string; launch?: VerificationLaunch; resolverPath?: string };
  checkout: string;
  maxBytes: number;
  timeoutMs: number;
};

function linuxSocketFilter() {
  // A private network namespace alone still allows connecting to host
  // Unix-domain sockets by pathname on a read-only bind mount.
  const arch = process.arch;
  if (arch !== "x64" && arch !== "arm64") return;
  const architecture = {
    x64: { audit: 0xc000003e, socket: 41 },
    arm64: { audit: 0xc00000b7, socket: 198 },
  }[arch];
  const loadWord = 0x20,
    jumpEqual = 0x15,
    jumpAtLeast = 0x35,
    ret = 0x06;
  const terminate = 0x80000000,
    permissionDenied = 0x00050001,
    allow = 0x7fff0000;
  const rules = [
    [loadWord, 0, 0, 4], // seccomp_data.arch
    [jumpEqual, 1, 0, architecture.audit],
    [ret, 0, 0, terminate],
    [loadWord, 0, 0, 0], // seccomp_data.nr
    [jumpAtLeast, 2, 0, 0x40000000], // Also block alternate x32 ABI syscall numbers.
    [jumpEqual, 1, 0, architecture.socket],
    [jumpEqual, 0, 1, 425], // io_uring_setup also exposes socket operations.
    [ret, 0, 0, permissionDenied],
    [ret, 0, 0, allow],
  ];
  const filter = Buffer.alloc(rules.length * 8);
  for (const [index, [code, onTrue, onFalse, argument]] of rules.entries()) {
    const offset = index * 8;
    filter.writeUInt16LE(code, offset);
    filter[offset + 2] = onTrue;
    filter[offset + 3] = onFalse;
    filter.writeUInt32LE(argument, offset + 4);
  }
  return filter;
}

function sandbox() {
  if (process.platform === "darwin") {
    // A fork could leave the group by creating a new session. Parsers can use
    // interpreter threads and exec, but cannot start a child process.
    const profile =
      "(version 1) (allow default) (deny file-write*) (deny network*) " +
      "(deny mach-lookup) (deny signal) (deny process-fork)";
    return { argv: ["/usr/bin/sandbox-exec", "-p", profile, ...parser.argv], detached: true };
  }
  if (process.platform === "linux") {
    const bwrap = Bun.which("bwrap", { PATH: path });
    const filter = linuxSocketFilter();
    if (bwrap && filter)
      return {
        argv: [
          bwrap,
          "--unshare-all",
          "--disable-userns",
          "--new-session",
          "--die-with-parent",
          "--as-pid-1",
          "--cap-drop",
          "ALL",
          "--ro-bind",
          "/",
          "/",
          "--proc",
          "/proc",
          "--remount-ro",
          "/proc",
          "--dev",
          "/dev",
          "--remount-ro",
          "/dev",
          "--chdir",
          parser.cwd,
          "--seccomp",
          "3",
          "--",
          ...parser.argv,
        ],
        filter,
        detached: false,
      };
  }
}

if (parser.launch) {
  try {
    parser.argv[0] = verificationExecutable(parser.launch, parser.cwd, { PATH: parser.resolverPath });
    parser.cwd = parser.launch.cwd;
  } catch {
    process.exit(1);
  }
}
const command = sandbox();
if (!command) process.exit(1);
const started = performance.now();
const child = spawn(command.argv[0], command.argv.slice(1), {
  cwd: parser.cwd,
  env: { PATH: path, LC_ALL: "C", FORGE_VERIFY_CHECKOUT: checkout },
  detached: command.detached,
  stdio: command.filter ? ["inherit", "pipe", "ignore", "pipe"] : ["inherit", "pipe", "ignore"],
});
function cancel() {
  // Darwin has only the session leader. On Linux terminating bwrap kills
  // the sandbox's PID 1, at which point the kernel terminates its descendants.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  process.exit(1);
}
if (command.filter) {
  const fd = child.stdio[3] as Writable;
  fd.once("error", cancel);
  fd.end(command.filter);
}
const timer = setTimeout(cancel, timeoutMs);
const chunks: Buffer[] = [];
let size = 0;
let drained = false;
child.once("error", cancel);
child.stdout!.once("error", cancel);
child.stdout!.once("end", () => {
  drained = true;
});
child.stdout!.on("data", (chunk: Buffer) => {
  size += chunk.length;
  if (size > maxBytes) cancel();
  chunks.push(chunk);
});
child.once("close", (status, signal) => {
  clearTimeout(timer);
  if (status !== 0 || signal || !drained || performance.now() - started >= timeoutMs) process.exit(1);
  process.stdout.write(Buffer.concat(chunks, size));
});
