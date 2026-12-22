import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/store";
import { fixtureSecret } from "../ledger/memory-fixture";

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
      const run = (
        options: string[] = [],
        command = ["ledger-hook"],
        event = {
          hook_event_name: "PostCompact",
          trigger: "auto",
          source: "",
        },
      ) => {
        const result = Bun.spawnSync([process.execPath, ...options, cli, ...command], {
          cwd: workbench,
          stdin: Buffer.from(JSON.stringify({ ...event, cwd: workbench })),
          env: {
            PATH: process.env.PATH,
            HOME: workbench,
            TEST_RULES_FILE: rulesPath,
            TEST_IDENTITY_FIELD: field,
            TEST_DESCRIPTOR_MARKER: marker,
          },
        });
        expect(result.exitCode).toBe(command[0] === "doctor" ? 1 : 0);
        expect(result.stderr.toString()).toBe("");
        const output = result.stdout.toString();
        expect(output.includes(fixtureSecret)).toBe(false);
        return JSON.parse(output);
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

      const compact = (options?: string[]) =>
        run(options, ["ledger-hook"], {
          hook_event_name: "SessionStart",
          source: "compact",
          trigger: "",
        }).hookSpecificOutput.additionalContext as string;
      expect(compact()).toBe(
        core + "\n\n" + activeTasks + "\n\n" + local + "\n按需重读 AGENTS.local.md 全文",
      );
      expect(compact(["--preload", script])).toBe(core + "\n\n" + activeTasks);
      expect(readFileSync(marker, "utf8")).toBe("closed");

      for (const name of ["models.toml", "ship-policy.yaml"]) {
        copyFileSync(join(import.meta.dir, "../../templates", name), join(workbench, ".workbench", name));
      }
      writeFileSync(rulesPath, fixtureSecret + " " + "x".repeat(8_000));
      const doctor = (options?: string[]) =>
        run(options, ["doctor", ".", "--json"]).issues.map((issue: { check: string }) => issue.check);
      expect(doctor()).toContain("compact-budget");
      expect(doctor(["--preload", script])).not.toContain("compact-budget");
      expect(readFileSync(marker, "utf8")).toBe("closed");
    } finally {
      rmSync(workbench, { recursive: true, force: true });
    }
  },
);
