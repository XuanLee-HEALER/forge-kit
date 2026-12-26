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

/** Read bounded ps output without logging process details on failure. */
function readProcessTable(args: string[], timeout = 1500): string | null {
  if (timeout <= 0) return null;
  const result = spawnSync("ps", args, {
    encoding: "utf8",
    timeout,
    killSignal: "SIGKILL",
    env: { ...process.env, LC_ALL: "C" },
    stdio: ["ignore", "pipe", "ignore"],
  });
  return result.status === 0 && !result.error ? result.stdout.trim() : null;
}

function parseProcessRow(line: string): ProcessRow | null {
  const match =
    /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.+)$/u.exec(
      line,
    );
  if (!match) return null;
  const pid = Number(match[1]);
  if (!Number.isSafeInteger(pid)) return null;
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

/** Read a single process with an immutable start stamp and terminal group. */
function processRow(pid: number): ProcessRow | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const output = readProcessTable([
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
  ]);
  const row = output ? parseProcessRow(output) : null;
  return row?.pid === pid ? row : null;
}

/** Capture ancestry in one ps invocation, failing closed if the snapshot cannot be parsed. */
function processSnapshot(timeout = 1500): Map<number, ProcessRow> | null {
  const output = readProcessTable(
    ["-ww", "-axo", "pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm="],
    timeout,
  );
  if (!output) return null;
  const rows = new Map<number, ProcessRow>();
  for (const line of output.split("\n")) {
    const row = parseProcessRow(line);
    if (!row || rows.has(row.pid)) return null;
    rows.set(row.pid, row);
  }
  return rows;
}

function foregroundCodex(row: ProcessRow): boolean {
  return (
    /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/.test(basename(row.command)) &&
    !daemonPath(row) &&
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

/** Parse Darwin's LC_ALL=C local lstart timestamp, rejecting invalid or ambiguous civil times. */
export function processStartSecond(stamp: string): number | null {
  const match =
    /^(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) +([0-9]{1,2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$/.exec(
      stamp,
    );
  if (!match) return null;
  const weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(match[1]);
  const month = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"].indexOf(
    match[2],
  );
  const [day, hour, minute, second, year] = match.slice(3).map(Number);
  const date = new Date(0);
  date.setFullYear(year, month, day);
  date.setHours(hour, minute, second, 0);
  const matches = (value: Date) =>
    value.getFullYear() === year &&
    value.getMonth() === month &&
    value.getDate() === day &&
    value.getDay() === weekday &&
    value.getHours() === hour &&
    value.getMinutes() === minute &&
    value.getSeconds() === second;
  if (!matches(date)) return null;
  const time = date.getTime();
  // A clock rollback can give another epoch the same local timestamp. Compare both nearby zone offsets.
  for (const delta of [-86_400_000, 86_400_000]) {
    const offset = new Date(time + delta).getTimezoneOffset() - date.getTimezoneOffset();
    if (offset && matches(new Date(time + offset * 60_000))) return null;
  }
  return time / 1000;
}

function daemonPath(row: ProcessRow): boolean {
  return row.command.includes("app-server-daemon");
}

function codexDaemon(row: ProcessRow): boolean {
  return daemonPath(row) && /^codex(?:-(?:aarch64|x86_64)-apple-darwin)?$/.test(basename(row.command));
}

/** Distinguish verified daemon ancestry from missing or unsafe foreground identity in one snapshot. */
export function codexAncestry(timeout = 1500): { root: ProcessIdentity | null; daemon: boolean } {
  const unknown = { root: null, daemon: false };
  const rows = processSnapshot(timeout);
  if (!rows) return unknown;
  let found: ProcessIdentity | null = null;
  let tty: string | undefined;
  let blocked = false;
  let pid = process.ppid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = rows.get(pid);
    if (!row || seen.has(pid) || row.ppid === pid || seen.has(row.ppid)) return unknown;
    seen.add(pid);
    if (codexDaemon(row)) return { root: null, daemon: true };
    if (daemonPath(row) || row.tty === "??" || row.tty === "?" || (tty && tty !== row.tty)) blocked = true;
    tty ??= row.tty;
    if (!blocked && foregroundCodex(row)) found = identity(row);
    pid = row.ppid;
  }
  return pid <= 1 && !blocked ? { root: found, daemon: false } : unknown;
}

/** Locate the actual root Codex process without crossing daemon or TTY boundaries. */
export function rootCodexIdentity(): ProcessIdentity | null {
  return codexAncestry().root;
}

/** A missing foreground identity alone does not prove a Codex daemon ancestor. */
export function isCodexDaemonAncestry(timeout = 1500): boolean {
  return codexAncestry(timeout).daemon;
}

/** Check that a previously registered PID is still the same foreground Codex process. */
export function liveCodex(identity: ProcessIdentity): boolean {
  const row = processRow(identity.pid);
  return Boolean(row && foregroundCodex(row) && sameProcess(identity, row));
}

/** Take a bounded snapshot for multiple related terminal and registered-process checks. */
export function terminalProcessSnapshot(timeout = 1500) {
  const rows = processSnapshot(timeout);
  if (!rows) return null;
  return {
    foregroundIdentity(pid: number): ProcessIdentity | null {
      const row = rows.get(pid);
      return row && foregroundCodex(row) ? identity(row) : null;
    },
    contains(codex: ProcessIdentity, terminalPid: number): boolean {
      const root = rows.get(codex.pid);
      if (!root || !foregroundCodex(root) || !sameProcess(codex, root)) return false;
      let pid = codex.pid;
      for (let depth = 0; depth < 24 && pid > 1; depth++) {
        const row = rows.get(pid);
        if (!row || row.tty !== codex.tty) return false;
        if (pid === terminalPid) return true;
        if (row.ppid === pid) return false;
        pid = row.ppid;
      }
      return false;
    },
  };
}

/** Prove a terminal process PID is the same process or its ancestor on the same TTY. */
export function processInTerminal(codex: ProcessIdentity, terminalPid: number): boolean {
  return terminalProcessSnapshot()?.contains(codex, terminalPid) ?? false;
}
