import { spyOn } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as codexArgv from "../../src/rex/codex-argv";

// Only the fixture's synthetic process table is queried. Explicit argv cases replace the
// default single executable argument, including independently selected notification snapshots.
spyOn(codexArgv, "readCodexArgv").mockImplementation((pid: number) => {
  const root = process.env.TMPDIR!;
  const phase = join(root, "ps-phase");
  const evidence = JSON.parse(process.env.REX_FIXTURE_ARGV ?? "{}");
  const overrides = existsSync(phase) ? evidence[readFileSync(phase, "utf8").trim()] : evidence;
  if (overrides && Object.hasOwn(overrides, pid)) return overrides[pid];
  const row = spawnSync(
    join(root, "bin", "ps"),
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
    { encoding: "utf8", timeout: 500, stdio: ["ignore", "pipe", "ignore"] },
  );
  if (row.status !== 0) return null;
  const match =
    /^\s*(\d+)\s+\d+\s+\d+\s+-?\d+\s+\S+\s+\S+\s+\w{3}\s+\w{3}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4}\s+(.+)$/u.exec(
      row.stdout.trim(),
    );
  return match && Number(match[1]) === pid ? [match[2]] : null;
});
