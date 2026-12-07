import { spawnSync as processProbe } from "node:child_process";
import { lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

function processState(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  const result = processProbe("/bin/ps", ["-o", "ppid=,stat=,lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  if (result.status === 1 && !result.stdout && !result.stderr) return;
  const [parent, status, ...started] = result.stdout?.trim().split(/\s+/) ?? [];
  if (result.error || result.status !== 0 || !parent || !status || !started.length)
    throw new Error("Cannot identify verification process " + pid);
  if (status.startsWith("Z")) return;
  return { identity: started.join(" "), parent: Number(parent), stopped: status.startsWith("T") };
}

export function verificationProcessIdentity(pid: number): string | undefined {
  return processState(pid)?.identity;
}

function verificationProcessOwnsFile(pid: number, path: string) {
  if (process.platform === "linux") {
    try {
      const file = lstatSync(path);
      const directory = "/proc/" + pid + "/fd";
      return readdirSync(directory).some((fd) => {
        const open = statSync(join(directory, fd), { throwIfNoEntry: false });
        return open?.dev === file.dev && open.ino === file.ino;
      });
    } catch {
      return false;
    }
  }
  const lsof = Bun.which("lsof", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
  if (!lsof) return false;
  const result = processProbe(lsof, ["-nP", "-a", "-p", String(pid), "-t", "--", path], {
    timeout: 1_000,
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === String(pid);
}

export function verifyPausedVerificationOwner(pid: number, identity?: string, witness?: string) {
  const state = processState(pid);
  if (
    state?.stopped &&
    (!identity || state.identity !== identity || !witness || !verificationProcessOwnsFile(pid, witness))
  )
    throw new Error("Cannot verify ownership of paused verification process PID " + pid);
}

function continueStopped(pid: number, path: string, identity?: string, parent?: number) {
  const before = processState(pid);
  if (!before?.stopped || (identity && before.identity !== identity) || (parent && before.parent !== parent))
    return;
  if (!verificationProcessOwnsFile(pid, path)) return;
  const current = processState(pid);
  if (!current?.stopped || current.identity !== before.identity || current.parent !== before.parent) return;
  try {
    process.kill(pid, "SIGCONT");
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export function resumeVerificationOwner(pid: number, identity: string, witness: string) {
  const owner = processState(pid);
  if (!owner?.stopped || owner.identity !== identity || !verificationProcessOwnsFile(pid, witness)) return;
  // The supervisor inherits the witness at spawn, before it can register its PID.
  const table = processProbe("/bin/ps", ["-Ao", "pid=,ppid="], { encoding: "utf8", timeout: 1_000 });
  if (table.status === 0) {
    for (const row of table.stdout.trim().split("\n")) {
      const [child, parent] = row.trim().split(/\s+/).map(Number);
      if (parent === pid) continueStopped(child, witness, undefined, pid);
    }
  }
  continueStopped(pid, witness, identity);
}

export function resumeVerificationSupervisor(pid: number, identity: string, witness: string) {
  continueStopped(pid, witness, identity);
}
