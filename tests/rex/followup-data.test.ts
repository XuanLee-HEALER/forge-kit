import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setupWorkbench } from "./approval-fixture";
import { rexFixture } from "./fixture";

test("R8 / T03-1: installation and repeated uninstall preserve a user's trailing lone CR", () => {
  const f = rexFixture();
  try {
    const path = join(f.config, "init.lua");
    for (const original of ["-- user\r", "-- user\r\nlocal value = 42\r"]) {
      writeFileSync(path, original);
      f.install();
      expect(readFileSync(path, "utf8").startsWith(original)).toBe(true);
      f.install();
      f.ok("rex", "uninstall", "--config-dir", f.config, "--no-reload");
      expect(readFileSync(path)).toEqual(Buffer.from(original));
      f.ok("rex", "uninstall", "--config-dir", f.config, "--no-reload");
      expect(readFileSync(path)).toEqual(Buffer.from(original));
    }
    // Old installations used the same separator marker for a lone CR and a plain LF.
    // An ambiguous CR preceding an LF marker must be retained.
    const legacyOriginal = "-- user\r";
    writeFileSync(
      path,
      legacyOriginal +
        "\n-- BEGIN forge-kit managed Rex integration (added separator)\n" +
        'pcall(require, "forge_kit")\n-- END forge-kit managed Rex integration\n',
    );
    f.ok("rex", "uninstall", "--config-dir", f.config, "--no-reload");
    expect(readFileSync(path)).toEqual(Buffer.from(legacyOriginal));
  } finally {
    f.cleanup();
  }
});

test("R6 / T06-3: one complete archive cannot establish usage across two ledger tasks", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    const root = realpathSync(f.work);
    const session_id = "fixture-shared-session";
    f.env.FORGE_SESSION_ID = session_id;
    for (const task of ["first-task", "second-task"]) {
      f.ok("ledger", "open", "--id", task, "--title", task, "--endpoint", "local", "--depth", "targeted");
    }
    const registry = join(f.env.XDG_DATA_HOME, "forge-kit", "sessions.jsonl");
    mkdirSync(dirname(registry), { mode: 0o700 });
    writeFileSync(
      registry,
      JSON.stringify({
        name: "fixture-1226-01",
        session_id,
        cwd: root,
        workbench_root: root,
        started_at: new Date().toISOString(),
      }) + "\n",
      { mode: 0o600 },
    );
    function archive(task_id: string) {
      const path = f.privateFile(
        `.workbench/audit/${task_id}/summary.json`,
        JSON.stringify({
          task_id,
          archive_status: "complete",
          billing_usage_incomplete: false,
          sessions: [
            {
              session_id,
              usage: {
                total_tokens: 13,
                cached_input_tokens: 2,
                uncached_input_tokens: 10,
                output_tokens: 1,
              },
            },
          ],
        }),
      );
      chmodSync(dirname(path), 0o700);
      chmodSync(dirname(dirname(path)), 0o700);
    }
    const query = () => JSON.parse(f.ok("rex", "sessions", "--json"));
    archive("first-task");
    expect(query()).toEqual([
      expect.objectContaining({
        session_id,
        forge_task: ["first-task", "second-task"],
        audit: ["first-task"],
        tokens: null,
      }),
    ]);
    archive("second-task");
    expect(query()).toEqual([
      expect.objectContaining({
        session_id,
        forge_task: ["first-task", "second-task"],
        audit: ["first-task", "second-task"],
        tokens: 13,
      }),
    ]);
  } finally {
    f.cleanup();
  }
});
