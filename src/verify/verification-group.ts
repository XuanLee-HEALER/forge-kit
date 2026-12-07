// This process starts a new group before launching the command. It owns its
// PGID through pipe draining, even after the command's former PID is reused.
import { spawn, spawnSync } from "node:child_process";

type Member = { pid: number; parent: number; group: number; identity: string };
type Job = { argv: string[]; cwd: string; env: NodeJS.ProcessEnv };
let drained = false;
let cancelling = false;

function processTable() {
  const result = spawnSync("/bin/ps", ["-Ao", "pid=,ppid=,pgid=,stat=,lstart="], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  const members = new Map<number, Member>();
  for (const row of (result.stdout ?? "").trim().split("\n")) {
    const [id, parent, group, status, ...started] = row.trim().split(/\s+/);
    if (!id || !parent || !status || status.startsWith("Z")) continue;
    members.set(Number(id), {
      pid: Number(id),
      parent: Number(parent),
      group: Number(group),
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

function forceStop(original: Member[] = []) {
  try {
    const members = processTable();
    const nested = new Map(descendants(members).map((member) => [member.pid, member]));
    for (const member of original) {
      const live = members.get(member.pid);
      if (live?.identity === member.identity && member.identity) nested.set(member.pid, live);
    }
    signalNestedGroups(nested.values(), "SIGKILL");
  } finally {
    signal(-process.pid, "SIGKILL");
  }
}

function stopGracefully() {
  if (cancelling || drained) return;
  cancelling = true;
  const original = descendants(processTable());
  // Keep the leader alive while descendants handle SIGTERM and release resources.
  process.on("SIGTERM", () => {});
  signalNestedGroups(original, "SIGTERM");
  signal(-process.pid, "SIGTERM");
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
  const command = spawn(message.argv[0], message.argv.slice(1), {
    cwd: message.cwd,
    env: message.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  command.stdout.pipe(process.stdout);
  command.stderr.pipe(process.stderr);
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
