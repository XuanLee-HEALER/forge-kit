import { spawnSync } from "node:child_process";
import { basename } from "node:path";

export interface ProcessIdentity {
  pid: number;
  started: string;
  tty: string;
}

interface ProcessRow extends ProcessIdentity {
  ppid: number;
  group: number;
  foreground: number;
  state: string;
  command: string;
}

/** Read a bounded process snapshot with an immutable start stamp and terminal group. */
function processRow(pid: number, deadline = Date.now() + 300): ProcessRow | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const timeout = Math.min(300, deadline - Date.now());
  if (timeout <= 0) return null;
  const result = spawnSync(
    "ps",
    [
      "-ww",
      "-p",
      String(pid),
      "-o",
      "pid=",
      "-o",
      "ppid=",
      "-o",
      "pgid=",
      "-o",
      "tpgid=",
      "-o",
      "tty=",
      "-o",
      "stat=",
      "-o",
      "lstart=",
      "-o",
      "comm=",
    ],
    {
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      env: { ...process.env, LC_ALL: "C" },
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  if (result.status !== 0 || result.error) return null;
  const match =
    /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(
      result.stdout.trim(),
    );
  if (!match || Number(match[1]) !== pid) return null;
  return {
    pid,
    ppid: Number(match[2]),
    group: Number(match[3]),
    foreground: Number(match[4]),
    tty: match[5],
    state: match[6],
    started: match[7],
    command: match[8],
  };
}

function foregroundCodex(row: ProcessRow): boolean {
  return (
    /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/.test(basename(row.command)) &&
    row.tty !== "??" &&
    row.tty !== "?" &&
    row.group > 0 &&
    row.foreground === row.group &&
    !/^[ZT]/.test(row.state)
  );
}

function identity(row: ProcessRow): ProcessIdentity {
  return { pid: row.pid, started: row.started, tty: row.tty };
}

export function sameProcess(a: ProcessIdentity, b: ProcessIdentity): boolean {
  return a.pid === b.pid && a.started === b.started && a.tty === b.tty;
}

/** Locate the actual root Codex process in a hook's ancestry, with foreground TTY evidence. */
export function rootCodexIdentity(): ProcessIdentity | null {
  const deadline = Date.now() + 600;
  let found: ProcessIdentity | null = null;
  let pid = process.ppid;
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = processRow(pid, deadline);
    if (!row) return null;
    if (foregroundCodex(row)) found = identity(row);
    if (row.ppid === pid) return null;
    pid = row.ppid;
  }
  return pid <= 1 ? found : null;
}

/** Check that a previously registered PID is still the same foreground Codex process. */
export function liveCodex(identity: ProcessIdentity): boolean {
  const row = processRow(identity.pid);
  return Boolean(row && foregroundCodex(row) && sameProcess(identity, row));
}

/** Prove a terminal process PID is the same process or its ancestor on the same TTY. */
export function processInTerminal(codex: ProcessIdentity, terminalPid: number): boolean {
  if (!liveCodex(codex)) return false;
  const deadline = Date.now() + 600;
  let pid = codex.pid;
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = processRow(pid, deadline);
    if (!row || row.tty !== codex.tty) return false;
    if (pid === terminalPid) return true;
    if (row.ppid === pid) return false;
    pid = row.ppid;
  }
  return false;
}
