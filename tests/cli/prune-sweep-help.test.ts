import { expect, test } from "bun:test";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

test("sweep help limits selection to CLOSED while heavy-runs accepts all terminal tasks", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    const sweepHelp = s.ok([...cli, "git", "sweep", "--help"]);
    expect(sweepHelp).toMatch(/--task <id>\s+[^\n]*CLOSED/);
    expect(sweepHelp).not.toMatch(/CANCELLED|ABANDONED/);
    const pruneHelp = s.ok([...cli, "ledger", "prune", "--help"]);
    expect(pruneHelp.replace(/\s+/g, " ")).toMatch(
      /--task <task_id> Restrict --heavy-runs to a terminal task \(CLOSED, CANCELLED, ABANDONED\)/,
    );
    expect(pruneHelp.replace(/\s+/g, " ")).toMatch(
      /--heavy-runs Preview terminal task \(CLOSED, CANCELLED, ABANDONED\)/,
    );

    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    for (const [id, command] of [
      ["cancelled", "cancel"],
      ["abandoned", "abandon"],
    ] as const) {
      s.ok([...cli, "ledger", "open", "--id", id, "--title", id, "--endpoint", "investigation"]);
      s.ok([...cli, "ledger", command, id, "--reason", "fixture finished"]);
      const sweep = s.run([...cli, "git", "sweep", "--task", id, "--no-fetch"]);
      expect(sweep.code).not.toBe(0);
      expect(sweep.err).toContain(`Sweep requires a CLOSED task: ${id}`);
      s.ok([...cli, "ledger", "prune", "--heavy-runs", "--task", id]);
    }
  } finally {
    s.cleanup();
  }
}, 60_000);
