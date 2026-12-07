// Embedded alongside the shared redactor in a separate Bun process. fd 3 is
// the parent's already-open private log. The project never inherits that fd.
import { linkSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import type { VerificationSupervisorLease } from "./verification-scheduling";
declare const groupProgram: string;
declare function secretRedactor(
  write: (data: string) => void,
  latin1: boolean,
): { write(data: string): void; finish(): void };
declare function redactSecrets(text: string): string;

const { argv, cwd, env, timeout, active, scheduled } = JSON.parse(readFileSync(0, "utf8")) as {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  active: string;
  scheduled?: VerificationSupervisorLease;
};
// Each writer owns a link. Expiring a dead CLI's link leaves the open
// supervisor's link in place, including while it is draining child output.
const writer = active.replace(/\.\d+\.active$/, "." + process.pid + ".active");
linkSync(active, writer);
process.on("exit", () => unlinkSync(writer));
function schedulingCancellation(): string | undefined {
  if (!scheduled) return;
  if (process.ppid !== scheduled.pid) return "Verification owner exited";
  try {
    const owner = JSON.parse(readFileSync(scheduled.path, "utf8"));
    if (owner?.token === scheduled.token && !owner.superseded) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return "Cannot read verification lease";
  }
  return "Verification superseded by a newer request";
}

if (scheduled) {
  const registration = scheduled.path + "." + scheduled.token + ".supervisor";
  const pending = registration + "." + process.pid + ".tmp";
  const probe = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  const identity = probe.stdout?.trim().replace(/\s+/g, " ");
  if (probe.status !== 0 || !identity) throw new Error("Cannot identify verification supervisor");
  try {
    writeFileSync(pending, JSON.stringify({ supervisor_pid: process.pid, process_identity: identity }), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(pending, registration);
  } finally {
    rmSync(pending, { force: true });
  }
  process.on("exit", () => rmSync(registration, { force: true }));
  const cancellation = schedulingCancellation();
  if (cancellation) {
    process.stderr.write(cancellation);
    process.exit(1);
  }
}
const inputPath = scheduled && writer + ".input";
if (inputPath) {
  writeFileSync(inputPath, "", { flag: "wx", mode: 0o400 });
  process.on("exit", () => rmSync(inputPath, { force: true }));
}
const owner = spawn(process.execPath, ["-e", groupProgram], {
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  detached: true,
});
let outcome: { reason: string } | undefined;
let reason = "";
owner.on("message", (message) => {
  outcome = message as { reason: string };
});
owner.send({ argv, cwd, env, inputPath }, (error) => {
  if (error) stop(error.message);
});

function stop(message: string, graceful = false) {
  if (reason) return;
  reason = message;
  // Only the live group leader receives this cancellation. It signals its
  // own group; the supervisor never targets a stored PID or PGID.
  if (!owner.connected) return;
  if (graceful) {
    owner.send({ cancel: true }, (error) => {
      if (error && owner.connected) owner.disconnect();
    });
  } else owner.disconnect();
}

const monitor =
  scheduled &&
  setInterval(() => {
    const cancellation = schedulingCancellation();
    if (cancellation) stop(cancellation, true);
  }, 150);

let previousChannel: string | undefined;
let partialLine = false;
let previousInput: string | undefined;
let partialInput = false;
let comparable = true;
function capture(stream: NodeJS.ReadableStream, channel: string) {
  let ended = false;
  const redactor = secretRedactor((data) => {
    if (!data.length) return;
    writeFileSync(3, data, "latin1");
    if (partialLine && previousChannel !== channel) comparable = false;
    previousChannel = channel;
    partialLine = !data.endsWith("\n");
  }, true);
  stream.setEncoding("latin1");
  stream.once("end", () => {
    ended = true;
  });
  stream.once("error", (error) => stop("Cannot drain verification output: " + error.message));
  function write(chunk?: string) {
    try {
      if (chunk === undefined) redactor.finish();
      else if (chunk.length) {
        if (partialInput && previousInput !== channel) comparable = false;
        previousInput = channel;
        partialInput = !chunk.endsWith("\n");
        redactor.write(chunk);
      }
    } catch (error) {
      stop("Cannot write verification log: " + (error instanceof Error ? error.message : String(error)));
    }
  }
  stream.on("data", write);
  return () => {
    if (!ended) stop("Verification output closed without draining");
    write();
  };
}
const flushStdout = capture(owner.stdout!, "stdout");
const flushStderr = capture(owner.stderr!, "stderr");
const timer = setTimeout(() => {
  stop((outcome ? "Verification output drain" : "Verification") + " timed out after " + timeout + " ms");
}, timeout);
owner.on("error", (error) => {
  reason = error.message;
});
owner.on("close", (code, signal) => {
  clearTimeout(timer);
  if (monitor) clearInterval(monitor);
  flushStdout();
  flushStderr();
  if (!reason) {
    if (signal) reason = "Verification group leader terminated by " + signal;
    else reason = outcome?.reason ?? "Verification command returned no status";
  }
  if (reason) process.stderr.write(redactSecrets(reason));
  else if (comparable) process.stdout.write("forge-verification-boundaries-v1\n");
  process.exitCode = reason || code === null || code < 0 ? 1 : code;
});
