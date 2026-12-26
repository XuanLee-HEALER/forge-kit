// This Bun process owns fd 3, the parent's already-open private log.
// The project never inherits that descriptor.
import { spawn, spawnSync } from "node:child_process";
import { linkSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { atomicWriteFile } from "../../shared/fs-safe";
import { redactSecrets, secretRedactor } from "../../shared/redact";
import { verificationGroupSource } from "./embedded-scripts";
import type { VerificationLaunch } from "./verification-launch";
import type { VerificationSupervisorLease } from "./verification-lease";

const { argv, cwd, env, timeout, active, scheduled, launch } = JSON.parse(readFileSync(0, "utf8")) as {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout: number;
  active: string;
  scheduled?: VerificationSupervisorLease;
  launch?: VerificationLaunch;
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
  atomicWriteFile(registration, JSON.stringify({ supervisor_pid: process.pid, process_identity: identity }), {
    mode: 0o600,
    temporaryPath: pending,
  });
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
const owner = spawn(process.execPath, ["-e", verificationGroupSource()], {
  stdio: ["ignore", "pipe", "pipe", "ipc"],
  detached: true,
});
let outcome: { reason: string } | undefined;
let reason = "";
owner.on("message", (message) => {
  const event = message as { started: true } | { reason: string };
  // Only the group leader can witness a successful command spawn. Report it
  // immediately so a subsequent timeout still has an execution witness.
  if ("started" in event) process.stdout.write("forge-verification-started-v1\n");
  else outcome = event;
});
owner.send({ argv, cwd, env, inputPath, launch }, (error) => {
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
let inputBytes = 0;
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
        // Each latin1 code unit represents one original byte, before redaction.
        inputBytes += chunk.length;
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
  process.stdout.write(`forge-verification-output-v1 ${inputBytes} ${comparable ? 1 : 0}\n`);
  process.exitCode = reason || code === null || code < 0 ? 1 : code;
});
