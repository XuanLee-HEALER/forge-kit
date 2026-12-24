// Embedded in the CLI. This process supervises the sandbox with a bounded
// stdout buffer and passes the official log to the sandbox on its stdin.
import { spawn } from "node:child_process";
import { verificationExecutable, type VerificationLaunch } from "../execution/verification-launch";

const path = "/usr/bin:/bin:/usr/sbin:/sbin";
const { parser, checkout, maxBytes, timeoutMs } = JSON.parse(process.env.FORGE_PARSER_JOB!) as {
  parser: { argv: string[]; cwd: string; launch?: VerificationLaunch; resolverPath?: string };
  checkout: string;
  maxBytes: number;
  timeoutMs: number;
};

function sandbox() {
  if (process.platform === "darwin") {
    // A fork could leave the group by creating a new session. Parsers can use
    // interpreter threads and exec, but cannot start a child process.
    const profile =
      "(version 1) (allow default) (deny file-write*) (deny network*) " +
      "(deny mach-lookup) (deny signal) (deny process-fork)";
    return { argv: ["/usr/bin/sandbox-exec", "-p", profile, ...parser.argv], detached: true };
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
  stdio: ["inherit", "pipe", "ignore"],
});
function cancel() {
  // Darwin has only the session leader.
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  process.exit(1);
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
