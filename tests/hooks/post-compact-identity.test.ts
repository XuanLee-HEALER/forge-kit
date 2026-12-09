import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/store";

const cli = join(import.meta.dir, "../../src/bin/cli.ts");

// Only the subprocess's opened rules descriptor sees a different identity.
const preload = `import { mock } from "bun:test";
import fs from "node:fs";
const { closeSync, fstatSync, statSync, writeFileSync } = fs;
const path = process.env.TEST_RULES_FILE;
const changed = process.env.TEST_IDENTITY_FIELD;
const expected = statSync(path);
let rulesFd;
mock.module("node:fs", () => ({
  ...fs,
  fstatSync(fd, ...options) {
    const opened = fstatSync(fd, ...options);
    if (opened.dev === expected.dev && opened.ino === expected.ino) {
      rulesFd = fd;
      opened[changed] += 1;
    }
    return opened;
  },
  closeSync(fd) {
    closeSync(fd);
    if (fd === rulesFd) writeFileSync(process.env.TEST_DESCRIPTOR_MARKER, "closed");
  },
}));
`;

test.each(["dev", "ino"])(
  "PostCompact skips rules on %s mismatch and reads them again on recovery",
  (field) => {
    const workbench = mkdtempSync(join(tmpdir(), "forge-post-compact-"));
    try {
      mkdirSync(join(workbench, ".workbench", "ledger"), { recursive: true });
      writeFileSync(join(workbench, ".workbench", "workbench.yaml"), "name: fixture\nrepos: []\n");
      const rulesPath = join(workbench, "AGENTS.local.md");
      const rules = "Review project checks before delivery.";
      writeFileSync(rulesPath, rules);
      const ledger = new Ledger(workbench);
      try {
        ledger.openTask({
          task_id: "fixture-task",
          title: "Fixture task",
          endpoint: "pr",
          depth: "full",
        });
      } finally {
        ledger.closeDb();
      }

      const script = join(workbench, "identity-preload.ts");
      const marker = join(workbench, "closed-descriptor");
      writeFileSync(script, preload);
      const input = Buffer.from(
        JSON.stringify({ hook_event_name: "PostCompact", cwd: workbench, trigger: "auto" }),
      );
      const run = (options: string[] = []) => {
        const result = Bun.spawnSync([process.execPath, ...options, cli, "ledger-hook"], {
          cwd: workbench,
          stdin: input,
          env: {
            PATH: process.env.PATH,
            HOME: workbench,
            TEST_RULES_FILE: rulesPath,
            TEST_IDENTITY_FIELD: field,
            TEST_DESCRIPTOR_MARKER: marker,
          },
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stderr.toString()).toBe("");
        return JSON.parse(result.stdout.toString()) as { systemMessage: string };
      };

      const matching = run();
      const parts = matching.systemMessage.split(/\n\n(?=\[Workbench )/);
      expect(parts).toHaveLength(3);
      const [core, local, activeTasks] = parts;
      expect(core).toStartWith("[Workbench Post-Compact Rules]\n");
      expect(local).toBe("[Workbench Local Rules (AGENTS.local.md)]\n" + rules);
      expect(activeTasks).toStartWith("[Workbench Active Task Ledgers]\n");
      expect(activeTasks).toContain("fixture-task");

      expect(run(["--preload", script])).toEqual({ ...matching, systemMessage: core + "\n\n" + activeTasks });
      expect(readFileSync(marker, "utf8")).toBe("closed");
      expect(run()).toEqual(matching);
    } finally {
      rmSync(workbench, { recursive: true, force: true });
    }
  },
);
