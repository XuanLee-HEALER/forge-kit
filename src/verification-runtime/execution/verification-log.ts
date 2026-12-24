import { defaultVerificationTimeout } from "../../workbench/verification-defaults";
export { defaultVerificationTimeout } from "../../workbench/verification-defaults";
import { createSha256 } from "../../shared/hash";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { taskRunDirectory } from "../../workbench/task-run-directory";
import { redactSecrets } from "../../shared/redact";
import { verificationSupervisorSource } from "./embedded-scripts";
import { fingerprintVerificationFailure, type FailureParser } from "../failure-parser/failure-parser";
import type { VerificationLaunch } from "./verification-launch";
import type { VerificationSupervisorLease } from "./verification-lease";

function writerGone(path: string, pid?: string) {
  if (pid) {
    try {
      process.kill(Number(pid), 0);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ESRCH";
    }
    if (process.platform === "linux") {
      // Match the inode because the supervisor opens it via the CLI's link.
      const directory = "/proc/" + pid + "/fd";
      try {
        const file = lstatSync(path);
        return !readdirSync(directory).some((fd) => {
          const open = statSync(join(directory, fd), { throwIfNoEntry: false });
          return open?.dev === file.dev && open.ino === file.ino;
        });
      } catch {
        return false;
      }
    }
  }
  // Older names have no owner. Remove only when the OS confirms no open fd.
  const lsof = Bun.which("lsof", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
  if (!lsof) return false;
  const check = spawnSync(lsof, ["-nP", ...(pid ? ["-a", "-p", pid] : []), "-t", "--", path], {
    timeout: 1000,
    encoding: "utf8",
  });
  return check.status === 1 && !check.stdout && !check.stderr && !check.error;
}

export function verificationLogDirectory(root: string, retentionDays: number, task?: string) {
  let dir = task ? taskRunDirectory(root, task) : join(root, ".workbench");
  for (const name of task ? ["verify"] : ["logs", "verify"]) {
    dir = join(dir, name);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!lstatSync(dir).isDirectory()) throw new Error("Expected verification log directory: " + dir);
  }
  chmodSync(dir, 0o700);
  try {
    writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const cutoff = Date.now() - retentionDays * 86_400_000;
  for (const name of readdirSync(dir)) {
    const owned = /^verify-[0-9a-f-]{36}(?:\.([1-9][0-9]{0,9}))?\.(active|log)$/.exec(name);
    if (!owned) continue;
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.mtimeMs < cutoff && (owned[2] === "log" || writerGone(path, owned[1])))
      rmSync(path, { force: true });
  }
  return dir;
}

export class VerificationLog {
  private readonly path: string;
  private readonly active: string;
  private readonly fd: number;
  private closed = false;
  private unsavedNote = "";
  private inputBytes = 0;
  private witnessedFailure = false;
  constructor(
    dir: string,
    private readonly scheduled?: VerificationSupervisorLease,
  ) {
    this.path = join(dir, "verify-" + randomUUID());
    this.active = this.path + "." + process.pid + ".active";
    this.fd = openSync(this.active, "wx+", 0o600);
  }

  run(
    argv: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    timeout = defaultVerificationTimeout,
    launch?: VerificationLaunch,
  ) {
    const ownerFd = this.scheduled?.ownerFd;
    // The supervisor still enforces the configured command timeout. A scheduled
    // cancellation can also need two bounded ownership checks around SIGTERM.
    const supervisorGrace = this.scheduled ? 5_000 : 2_500;
    const proc = spawnSync(process.execPath, ["-e", verificationSupervisorSource()], {
      timeout: Math.min(2_147_483_647, timeout + supervisorGrace),
      killSignal: "SIGKILL",
      cwd: dirname(process.execPath),
      env: { PATH: process.env.PATH },
      stdio: ["pipe", "pipe", "pipe", this.fd, ...(ownerFd === undefined ? [] : [ownerFd])],
      input: JSON.stringify({
        argv,
        cwd,
        env,
        timeout,
        active: this.active,
        scheduled: this.scheduled,
        launch,
      }),
      encoding: "utf8",
    });
    const termination =
      (proc.error as NodeJS.ErrnoException)?.code === "ETIMEDOUT"
        ? "Verification supervisor timed out after " + timeout + " ms"
        : redactSecrets(
            proc.error?.message ||
              proc.stderr ||
              (proc.signal
                ? "Verification supervisor terminated by " + proc.signal
                : proc.status === null
                  ? "Verification supervisor returned no status"
                  : ""),
          );
    if (termination) this.note(termination);
    const output = /^forge-verification-output-v1 (\d+) ([01])\n$/.exec(proc.stdout ?? "");
    if (output) this.inputBytes += Number(output[1]);
    this.witnessedFailure = !termination && proc.status !== 0 && output?.[2] === "1";
    return { code: proc.status ?? 1, termination };
  }

  read(offset: number, consume: (chunk: Buffer) => void) {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes: number;
    while ((bytes = readSync(this.fd, buffer, 0, buffer.length, offset)) > 0) {
      offset += bytes;
      consume(buffer.subarray(0, bytes));
    }
  }

  note(message: string) {
    this.witnessedFailure = false;
    const clean = redactSecrets(message);
    try {
      writeFileSync(this.fd, "\n" + clean + "\n");
    } catch (error) {
      this.unsavedNote =
        clean.slice(-2048) +
        "\nCannot append to verification log: " +
        redactSecrets(error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * Finalize the output digest, publish failed or requested successful logs and close the journal.
   * Check the byte limit for all failed stage logs, and fingerprint only witnessed output.
   * Read or publication errors propagate to the caller.
   */
  finish(
    failed: boolean,
    keepSuccess = false,
    evidence?: {
      checkout: string;
      bindParser: () => FailureParser | undefined;
      maxInputBytes: number;
    },
  ) {
    const publish = failed || keepSuccess;
    const hash = createSha256();
    let tail = Buffer.alloc(0);
    let bytes = 0;
    const chunks: Buffer[] = [];
    const maxInputBytes = failed ? evidence?.maxInputBytes : undefined;
    const witnessed = failed && evidence && this.witnessedFailure;
    let inputOverLimit = maxInputBytes !== undefined && this.inputBytes > maxInputBytes;
    this.read(0, (chunk) => {
      hash.update(chunk);
      if (publish) tail = Buffer.concat([tail, chunk]).subarray(-2048);
      if (maxInputBytes === undefined || inputOverLimit) return;
      bytes += chunk.length;
      inputOverLimit = bytes > maxInputBytes;
      if (inputOverLimit) chunks.length = 0;
      else if (witnessed) chunks.push(Buffer.from(chunk));
    });
    const output = [tail.toString().trim(), this.unsavedNote].filter(Boolean).join("\n");
    const output_sha256 = hash.digest("hex");
    const failure_fingerprint =
      witnessed && !inputOverLimit
        ? fingerprintVerificationFailure(
            Buffer.concat(chunks, bytes),
            evidence.checkout,
            evidence.bindParser,
            evidence.maxInputBytes,
          )
        : undefined;
    const result = {
      output_sha256,
      ...(witnessed && {
        output_boundary: { version: 1, sha256: output_sha256, checkout: evidence.checkout },
      }),
      ...(inputOverLimit && { failure_parser_input_over_limit: true as const }),
      ...(failure_fingerprint && { failure_fingerprint }),
      ...(publish && {
        output_excerpt: output || (failed ? "Verification failed without output" : ""),
        log_path: this.path + ".log",
      }),
    };
    if (publish) renameSync(this.active, this.path + ".log");
    this.dispose();
    return result;
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    closeSync(this.fd);
    rmSync(this.active, { force: true });
  }
}
