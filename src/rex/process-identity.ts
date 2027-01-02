import { spawnSync } from "node:child_process";
import { codexExecutable, readCodexArgv } from "./codex-argv";

export interface ProcessIdentity {
  pid: number;
  started: string;
  tty: string;
}

type CodexKind = "ordinary" | "daemon" | "unknown";

interface ProcessRow extends ProcessIdentity {
  codexKind?: CodexKind;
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
function processRow(pid: number, timeout = 1500): ProcessRow | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const output = readProcessTable(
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
    timeout,
  );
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

function foregroundCodexCandidate(row: ProcessRow): boolean {
  return (
    codexExecutable(row.command) &&
    row.tty !== "??" &&
    row.tty !== "?" &&
    row.group > 0 &&
    row.foreground === row.group &&
    !/^[ZT]/.test(row.state)
  );
}

function foregroundCodex(row: ProcessRow): boolean {
  return row.codexKind === "ordinary" && foregroundCodexCandidate(row);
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

const globalFlags = new Set([
  "--oss",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--strict-config",
  "--cloud",
  "--worktree",
  "--approve-for-me",
  "--dangerously-bypass-approvals-and-sandbox",
  "--yolo",
  "--dangerously-bypass-hook-trust",
  "--help",
  "-h",
  "--version",
  "-V",
]);
const globalValues = new Set([
  "-c",
  "--config",
  "-C",
  "--cd",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-s",
  "--sandbox",
  "-a",
  "--ask-for-approval",
  "--enable",
  "--disable",
  "--add-dir",
  "--remote",
  "--remote-auth-token-env",
  "--env",
  "--local-provider",
]);

/** Classify only command and option positions in independent argv fields. */
function argvKind(argv: string[]): CodexKind {
  for (let index = 1; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "app-server" || arg === "--managed-daemon") return "daemon";
    if (arg === "--" || !arg.startsWith("-") || arg === "-") return "ordinary";
    if (globalFlags.has(arg)) continue;
    if (globalValues.has(arg)) {
      const value = argv[++index];
      if (value === undefined || value.startsWith("-")) return "unknown";
      continue;
    }
    const equals = arg.indexOf("=");
    if (arg.startsWith("--") && equals > 0 && globalValues.has(arg.slice(0, equals))) continue;
    if (arg.length > 2 && globalValues.has(arg.slice(0, 2))) continue;
    // Codex consumes one attached image value, but separate image arguments are variadic.
    if (arg.startsWith("--image=") || (arg.startsWith("-i") && arg.length > 2)) {
      if (arg === "--image=" || arg === "-i=") return "unknown";
      continue;
    }
    if (arg === "-i" || arg === "--image") {
      const value = argv[++index];
      if (value === undefined || value.startsWith("-")) return "unknown";
      while (index + 1 < argv.length && !argv[index + 1].startsWith("-")) index++;
      continue;
    }
    return "unknown";
  }
  return "ordinary";
}

/** Bind the targeted argv observation to a single snapshot row, caching only its classification. */
function classify(row: ProcessRow, deadline: number): CodexKind {
  if (row.codexKind !== undefined) return row.codexKind;
  let kind: CodexKind = "unknown";
  if (row.command.includes("app-server-daemon")) kind = "daemon";
  else if (!codexExecutable(row.command)) kind = "ordinary";
  else if (Date.now() < deadline) {
    const argv = readCodexArgv(row.pid);
    if (
      Array.isArray(argv) &&
      argv[0] === row.command &&
      argv.every((arg) => typeof arg === "string" && !arg.includes("\0"))
    ) {
      const observed = processRow(row.pid, deadline - Date.now());
      if (
        observed &&
        Date.now() < deadline &&
        sameProcess(row, observed) &&
        row.ppid === observed.ppid &&
        row.group === observed.group &&
        row.foreground === observed.foreground &&
        row.command === observed.command &&
        !/^[ZT]/.test(observed.state)
      ) {
        kind = argv.daemonPath ? "daemon" : argvKind(argv);
      }
    }
  }
  row.codexKind = kind;
  return kind;
}

/** Eagerly classify only the ancestors reachable from a caller at snapshot capture. */
function classifyAncestry(rows: Map<number, ProcessRow>, pid: number, deadline: number): void {
  const seen = new Set<number>();
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = rows.get(pid);
    if (!row || seen.has(pid)) return;
    seen.add(pid);
    classify(row, deadline);
    pid = row.ppid;
  }
}

/** Find a continuous terminal prefix, retaining a boundary candidate only for explicit Rex source proof. */
export function sourceCodexAncestry(timeout = 1500, automation = false) {
  const unknown = { root: null, daemon: false, terminalCandidate: null, detachedCandidate: null };
  const deadline = Date.now() + timeout;
  const rows = processSnapshot(timeout);
  if (!rows) return unknown;
  classifyAncestry(rows, process.ppid, deadline);
  if (Date.now() >= deadline) return unknown;
  let found: ProcessIdentity | null = null;
  let tty: string | undefined;
  let blocked = false;
  let conflicting = false;
  let terminalCandidate: ProcessIdentity | null = null;
  let pid = process.ppid;
  const seen = new Set<number>();
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = rows.get(pid);
    if (!row || seen.has(pid) || row.ppid === pid || seen.has(row.ppid)) return unknown;
    seen.add(pid);
    if (row.codexKind === "daemon" && codexExecutable(row.command)) return { ...unknown, daemon: true };
    const noTty = row.tty === "??" || row.tty === "?";
    if (!blocked && noTty && row.codexKind === "ordinary" && found && !conflicting) terminalCandidate = found;
    if (row.codexKind !== "ordinary") terminalCandidate = null;
    if (row.codexKind !== "ordinary" || row.tty === "??" || row.tty === "?" || (tty && tty !== row.tty))
      blocked = true;
    tty ??= row.tty;
    if (!blocked && foregroundCodex(row)) {
      conflicting ||= found !== null;
      found = identity(row);
    }
    pid = row.ppid;
  }
  if (pid > 1 || Date.now() >= deadline) return unknown;
  return {
    root: blocked ? null : found,
    daemon: false,
    detachedCandidate: automation ? detachedAutomationCandidate(rows, deadline) : null,
    terminalCandidate:
      terminalCandidate && processStartSecond(terminalCandidate.started) !== null ? terminalCandidate : null,
  };
}

/** Only automation may cross a continuous detached prefix to the first live foreground Codex. */
function detachedAutomationCandidate(rows: Map<number, ProcessRow>, deadline: number) {
  const caller = rows.get(process.pid);
  if (!caller || caller.ppid !== process.ppid || !["?", "??"].includes(caller.tty)) return null;
  let candidate: ProcessIdentity | null = null;
  let pid = caller.pid;
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = rows.get(pid);
    if (!row || classify(row, deadline) !== "ordinary" || !validNotificationRow(row)) return null;
    if (!["?", "??"].includes(row.tty)) {
      if (!candidate) {
        if (!foregroundCodex(row) || !/^ttys[0-9]+$/.test(row.tty)) return null;
        candidate = identity(row);
      } else if (row.tty !== candidate.tty || codexExecutable(row.command)) return null;
    } else if (codexExecutable(row.command)) return null;
    pid = row.ppid;
  }
  return pid === 1 && Date.now() < deadline ? candidate : null;
}

/** Distinguish verified daemon ancestry from missing or unsafe foreground identity in one snapshot. */
export function codexAncestry(timeout = 1500): { root: ProcessIdentity | null; daemon: boolean } {
  const { root, daemon } = sourceCodexAncestry(timeout);
  return { root, daemon };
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
  const deadline = Date.now() + 1500;
  const row = processRow(identity.pid);
  return Boolean(
    row && classify(row, deadline) === "ordinary" && foregroundCodex(row) && sameProcess(identity, row),
  );
}

/** Take a bounded snapshot for multiple related terminal and registered-process checks. */
export function terminalProcessSnapshot(timeout = 1500) {
  const deadline = Date.now() + timeout;
  const rows = processSnapshot(timeout);
  if (!rows) return null;
  return {
    // Unknown evidence for an otherwise eligible process must not eliminate a potential candidate.
    foregroundIdentity(pid: number, expected?: ProcessIdentity): ProcessIdentity | "unknown" | null {
      const row = rows.get(pid);
      if (!row || !foregroundCodexCandidate(row) || (expected && !sameProcess(expected, row))) return null;
      const kind = classify(row, deadline);
      if (kind === "unknown" || Date.now() >= deadline) return "unknown";
      return kind === "ordinary" ? identity(row) : null;
    },
    contains(codex: ProcessIdentity, terminalPid: number): boolean {
      const root = rows.get(codex.pid);
      if (
        !root ||
        classify(root, deadline) !== "ordinary" ||
        !foregroundCodex(root) ||
        !sameProcess(codex, root)
      )
        return false;
      let pid = codex.pid;
      for (let depth = 0; depth < 24 && pid > 1; depth++) {
        const row = rows.get(pid);
        if (!row || row.tty !== codex.tty || classify(row, deadline) !== "ordinary") return false;
        if (pid === terminalPid) return Date.now() < deadline;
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

interface NotificationProcessRow extends ProcessRow {
  uid: number;
}

/** Capture notification ancestry with ownership evidence, leaving binding snapshots unchanged. */
export function notificationProcessSnapshot(timeout: number): Map<number, NotificationProcessRow> | null {
  const deadline = Date.now() + timeout;
  const output = readProcessTable(
    ["-ww", "-axo", "uid=,pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm="],
    timeout,
  );
  if (!output) return null;
  const rows = new Map<number, NotificationProcessRow>();
  for (const line of output.split("\n")) {
    const match = /^\s*(-?\d+)\s+(.+)$/.exec(line);
    if (!match) return null;
    const uid = Number(match[1]);
    const row = parseProcessRow(match[2]);
    if (!Number.isSafeInteger(uid) || !row || rows.has(row.pid)) return null;
    rows.set(row.pid, { ...row, uid });
  }
  classifyAncestry(rows, process.pid, deadline);
  return Date.now() < deadline ? rows : null;
}

/** Prove the live PPID chain from the caller to the terminal child through its foreground. */
export function notificationAncestry(
  rows: Map<number, NotificationProcessRow>,
  foregroundPid: number,
  childPid: number,
  uid: number,
  loginChild: boolean,
): NotificationProcessRow[] | null {
  const foreground = rows.get(foregroundPid);
  const child = rows.get(childPid);
  if (!child || (loginChild ? child.uid !== 0 || child.command !== "/usr/bin/login" : child.uid !== uid))
    return null;
  if (
    !foreground ||
    foreground.uid !== uid ||
    !/^ttys[0-9]+$/.test(foreground.tty) ||
    foreground.group <= 0 ||
    foreground.foreground !== foreground.group ||
    !validNotificationRow(foreground)
  )
    return null;
  const chain: NotificationProcessRow[] = [];
  const seen = new Set<number>();
  let pid = process.pid;
  let foundForeground = false;
  for (let depth = 0; depth < 24 && pid > 1; depth++) {
    const row = rows.get(pid);
    if (
      !row ||
      seen.has(pid) ||
      seen.has(row.ppid) ||
      row.ppid === pid ||
      !validNotificationRow(row) ||
      row.codexKind !== "ordinary" ||
      (pid === process.pid && row.ppid !== process.ppid)
    )
      return null;
    seen.add(pid);
    chain.push(row);
    if (pid === foregroundPid) foundForeground = true;
    if (row.tty !== foreground.tty && (foundForeground || (row.tty !== "?" && row.tty !== "??"))) return null;
    if (pid === childPid) return foundForeground ? chain : null;
    pid = row.ppid;
  }
  return null;
}

function validNotificationRow(row: ProcessRow): boolean {
  return (
    Number.isSafeInteger(row.ppid) &&
    Number.isSafeInteger(row.group) &&
    Number.isSafeInteger(row.foreground) &&
    processStartSecond(row.started) !== null &&
    /^[DRUSI]/.test(row.state)
  );
}

/** A proof must refer to the same live process identities, terminal and job-control groups. */
export function sameNotificationAncestry(
  before: NotificationProcessRow[],
  after: NotificationProcessRow[],
): boolean {
  return (
    before.length === after.length &&
    before.every((row, index) => {
      const other = after[index];
      return (
        sameProcess(row, other) &&
        row.ppid === other.ppid &&
        row.group === other.group &&
        row.foreground === other.foreground &&
        row.uid === other.uid
      );
    })
  );
}
