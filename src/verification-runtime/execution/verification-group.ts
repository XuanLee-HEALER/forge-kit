// This process starts a new group before launching the command. It owns its
// PGID through pipe draining, even after the command's former PID is reused.
import { spawn, spawnSync } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, statSync } from "node:fs";

import { verificationExecutable, type VerificationLaunch } from "./verification-launch";

type Member = { pid: number; parent: number; group: number; uid: number; identity: string };
type Job = {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  inputPath?: string;
  launch?: VerificationLaunch;
};
type Input = { path: string; dev: number; ino: number };
let drained = false;
let cancelling = false;
let input: Input | undefined;

function processTable() {
  const result = spawnSync("/bin/ps", ["-Ao", "pid=,ppid=,pgid=,uid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  const members = new Map<number, Member>();
  for (const row of (result.stdout ?? "").trim().split("\n")) {
    const [id, parent, group, uid, status, ...started] = row.trim().split(/\s+/);
    if (!id || !parent || !status || status.startsWith("Z")) continue;
    members.set(Number(id), {
      pid: Number(id),
      parent: Number(parent),
      group: Number(group),
      uid: Number(uid),
      identity: started.join(" "),
    });
  }
  return members;
}

function descendants(members: Map<number, Member>) {
  const children = new Map<number, Member[]>();
  for (const member of members.values()) {
    const list = children.get(member.parent) ?? [];
    list.push(member);
    children.set(member.parent, list);
  }
  const tree = children.get(process.pid) ?? [];
  for (const member of tree) tree.push(...(children.get(member.pid) ?? []));
  return tree;
}

function signal(pid: number, kind: NodeJS.Signals) {
  try {
    process.kill(pid, kind);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH")
      process.stderr.write("Cannot stop verification descendant\n");
  }
}

function signalNestedGroups(members: Iterable<Member>, kind: NodeJS.Signals) {
  const groups = new Set<number>();
  for (const { group } of members) if (group > 0 && group !== process.pid) groups.add(group);
  for (const group of groups) signal(-group, kind);
}

function matchesInput(stats: { dev: number; ino: number } | undefined, witness: Input) {
  return stats?.dev === witness.dev && stats.ino === witness.ino;
}

function inputHolders(witness: Input, candidates: Member[]) {
  if (process.platform === "linux") {
    return candidates.filter(({ pid }) => {
      try {
        const fd = statSync("/proc/" + pid + "/fd/0", { throwIfNoEntry: false });
        return matchesInput(fd, witness);
      } catch {
        return false;
      }
    });
  }
  const lsof = Bun.which("lsof", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
  if (!lsof) return [];
  try {
    if (!matchesInput(lstatSync(witness.path, { throwIfNoEntry: false }), witness)) return [];
    const result = spawnSync(lsof, ["-nP", "-a", "-d", "0", "-t", "--", witness.path], {
      timeout: 1_000,
      encoding: "utf8",
    });
    if (result.status !== 0 || !matchesInput(lstatSync(witness.path, { throwIfNoEntry: false }), witness))
      return [];
    const pids = new Set(result.stdout.trim().split("\n").map(Number));
    return candidates.filter(({ pid }) => pids.has(pid));
  } catch {
    return [];
  }
}

function signalReparentedWriters(
  members: Map<number, Member>,
  nested: Iterable<Member>,
  kind: NodeJS.Signals,
) {
  if (!input) return;
  const nestedIds = new Set(Array.from(nested, ({ pid }) => pid));
  const candidates = [...members.values()].filter(
    ({ pid, group, uid }) =>
      pid > 0 && group !== process.pid && uid === process.getuid?.() && !nestedIds.has(pid),
  );
  const holders = inputHolders(input, candidates);
  if (!holders.length) return;
  const current = processTable();
  for (const { pid, identity } of holders) {
    const live = current.get(pid);
    if (identity && live?.identity === identity && live.group !== process.pid) signal(pid, kind);
  }
}

function forceStop(original: Member[] = []) {
  try {
    const members = processTable();
    const nested = new Map(descendants(members).map((member) => [member.pid, member]));
    for (const member of original) {
      const live = members.get(member.pid);
      if (live?.identity === member.identity && member.identity) nested.set(member.pid, live);
    }
    signalNestedGroups(nested.values(), "SIGKILL");
    if (cancelling) signalReparentedWriters(members, nested.values(), "SIGKILL");
  } finally {
    signal(-process.pid, "SIGKILL");
  }
}

function stopGracefully() {
  if (cancelling || drained) return;
  cancelling = true;
  const members = processTable();
  const original = descendants(members);
  // Keep the leader alive while descendants handle SIGTERM and release resources.
  process.on("SIGTERM", () => {});
  signalNestedGroups(original, "SIGTERM");
  signal(-process.pid, "SIGTERM");
  signalReparentedWriters(members, original, "SIGTERM");
  setTimeout(() => forceStop(original), 1_500);
}

process.on("disconnect", () => {
  if (!drained && !cancelling) forceStop();
});

process.on("message", (message: Job | { cancel: true }) => {
  if ("cancel" in message) {
    stopGracefully();
    return;
  }
  const stdin = message.inputPath ? openSync(message.inputPath, "r") : "ignore";
  let command: ReturnType<typeof spawn>;
  try {
    if (message.inputPath && typeof stdin === "number") {
      const { dev, ino } = fstatSync(stdin);
      input = { path: message.inputPath, dev, ino };
    }
    const { launch, argv, cwd, env } = message;
    const executable = launch ? verificationExecutable(launch, cwd, env) : argv[0];
    command = spawn(executable, argv.slice(1), {
      ...(launch && { argv0: argv[0] }),
      cwd: launch?.cwd ?? cwd,
      env: message.env,
      stdio: [stdin, "pipe", "pipe"],
    });
  } catch (error) {
    if (!message.launch) throw error;
    if (process.connected) process.send?.({ reason: (error as Error).message });
    drained = true;
    process.exitCode = 1;
    if (process.connected) process.disconnect?.();
    return;
  } finally {
    if (typeof stdin === "number") closeSync(stdin);
  }
  command.stdout!.pipe(process.stdout);
  command.stderr!.pipe(process.stderr);
  command.on("error", (error) => {
    if (process.connected) process.send?.({ reason: error.message });
  });
  command.on("exit", (_code, signal) => {
    if (process.connected) process.send?.({ reason: signal ? "Process terminated by " + signal : "" });
  });
  command.on("close", (code) => {
    if (cancelling) return;
    drained = true;
    process.exitCode = code === null || code < 0 ? 1 : code;
    if (process.connected) process.disconnect?.();
  });
});
