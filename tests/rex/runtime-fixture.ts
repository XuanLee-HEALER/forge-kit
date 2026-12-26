import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RexFixture } from "./fixture";

export const stamp = "Sat Dec 26 00:01:00 2026";
export const parentPid = process.pid;
export const daemonPid = parentPid + 1_000_000;
export const panePid = parentPid + 1_000_001;
export const paneChild = parentPid + 1_000_002;

export function row(
  pid: number,
  ppid: number,
  tty: string,
  command: string,
  group = pid,
  foreground = group,
  state = "S",
  started = stamp,
) {
  return [pid, ppid, group, foreground, tty, state, started, command].join(" ");
}

/** Darwin ps snapshot and exact single-PID reads share the same synthetic process table. */
export function psTable(f: RexFixture, rows: string[]) {
  const table = f.privateFile("../ps-table", rows.join("\n") + "\n");
  writeFileSync(
    join(f.bin, "ps"),
    `#!/bin/sh
case "$*" in
  "-ww -axo pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=") cat "${table}"; exit 0;;
esac
[ "$#" = 19 ] && [ "$1 $2" = "-ww -p" ] || exit 1
awk -v pid="$3" '$1 == pid { print; found=1 } END { if (!found) exit 1 }' "${table}"
`,
    { mode: 0o755 },
  );
}

export function directPs(f: RexFixture) {
  psTable(f, [row(parentPid, 1, "ttys999", "/fixture/codex")]);
}

export function daemonPs(f: RexFixture, extra: string[] = [], tty = "??") {
  psTable(f, [
    row(parentPid, daemonPid, tty, "/fixture/sh"),
    row(daemonPid, panePid, tty, "/fixture/app-server-daemon/codex"),
    row(panePid, paneChild, "ttys998", "/fixture/codex"),
    row(paneChild, 1, "ttys998", "/bin/sh"),
    ...extra,
  ]);
}

export function terminal(f: RexFixture, pid = parentPid, cwd = realpathSync(f.work)) {
  return { child: { pid }, foreground: { pid, cwd }, last_exit: null };
}
