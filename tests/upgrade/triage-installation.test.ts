import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { auditFixture } from "../helpers/audit-cli";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { snapshot } from "../helpers/ledger-snapshot";
import { kit, sandbox } from "../helpers/sandbox";
import { upgradedStatus } from "./parent-field-expectations";

for (const version of ["0.5.7", "0.6.2"] as const)
  test(`S01/V01 v${version} sync discovers triage and retains old instances and history`, () => {
    const s = sandbox();
    try {
      const historical = historicalKit(s, version);
      const old = join(historical, "bin/forge");
      s.ok([old, "init", s.work]);
      const lock = () => JSON.parse(s.read(".workbench/kit-lock.json")).kit_version;
      expect(lock()).toBe(version);
      s.git(s.work, "init", "-b", "main");
      s.git(s.work, "config", "user.name", "Upgrade Fixture");
      s.git(s.work, "config", "user.email", "fixture@example.invalid");
      s.privateFile("seed.txt", "local Git baseline\n");
      s.git(s.work, "add", "--", "seed.txt");
      s.git(s.work, "commit", "-m", "Local Git baseline");
      const sha = s.git(s.work, "rev-parse", "HEAD").trim();
      s.ok([old, "add-repo", s.work, "--workbench", s.work]);

      const config = ".workbench/workbench.yaml";
      const originalConfig = s.read(config);
      const priorCfg = parse(originalConfig);
      expect(priorCfg.extensions?.runtime).toBeUndefined();
      const custom = ".workbench/custom/triage";
      const privateText =
        "---\nname: triage\ndescription: Private triage fixture\n---\n\nRead private fixture logs.\n";
      const privateSkill = s.privateFile(custom + "/SKILL.md", privateText);
      const privateFiles = ["AGENTS.local.md", ".workbench/root-repo.md", ".workbench/models.toml"];
      for (const path of privateFiles)
        s.privateFile(path, s.read(path) + "\n# Authored fixture " + path + "\n");
      const saved = privateFiles.map((path) => [path, s.read(path)] as const);
      const f = auditFixture(s);
      f.open("existing", ["--repo", ".", "--branch", "main"]);
      const originalTip = f.call("tip", "existing");
      const originalStatus = upgradedStatus(f.status("existing"));
      const originalLedger = snapshot(s.work);
      const taskTable = originalLedger.schema.findIndex(({ name }) => name === "tasks");
      const upgradedLedger = {
        schema: [
          {
            name: "break_glass",
            columns: [
              "break_glass_id",
              "reason",
              "status",
              "session_id",
              "ttl_minutes",
              "prepared_at",
              "activated_at",
              "expires_at",
              "exited_at",
              "exit_summary",
            ],
          },
          {
            name: "break_glass_commands",
            columns: [
              "id",
              "break_glass_id",
              "session_id",
              "tool_use_id",
              "command",
              "cwd",
              "ts",
              "returned_at",
              "exit_code",
            ],
          },
          ...originalLedger.schema.map((table, index) =>
            index === taskTable ? { ...table, columns: [...table.columns, "parent_task_id"] } : table,
          ),
        ],
        rows: [
          [],
          [],
          ...originalLedger.rows.map((rows, index) =>
            index === taskTable ? rows.map((row) => [...row, null]) : rows,
          ),
        ],
      };
      const installed = releaseCLI(s);
      const run = (...args: string[]) => s.ok([s.forge, ...args]);
      const sync = () => s.ok([installed, "sync", s.work]);
      const skill = () => JSON.parse(run("instance", "show", "skill", "triage", "--json"));
      const triagePath = ".agents/skills/triage/SKILL.md";
      const core = readFileSync(join(kit, "core", triagePath), "utf8");
      expect(core.trimEnd().split("\n").length).toBeLessThanOrEqual(25);
      const body = core.split(/\n---\n/)[1].trim();

      for (let i = 0; i < 2; i++) {
        sync();
        expect(lock()).toBe(currentVersion);
        expect(s.read(config)).toBe(originalConfig);
        for (const [path, bytes] of saved) expect(s.read(path)).toBe(bytes);
        expect(f.status("existing")).toEqual(originalStatus);
        expect(f.call("tip", "existing")).toBe(originalTip);
        expect(f.json("verify", "--task", "existing", "--json").ok).toBe(true);
        expect(snapshot(s.work)).toEqual(upgradedLedger);
        expect(skill()).toMatchObject({ source: "core" });
        expect(skill().value.body.trim()).toBe(body);
        expect(s.read(triagePath)).toBe(core);
        const entries = JSON.parse(run("instance", "list", "--json"));
        expect(entries).toContainEqual(
          expect.objectContaining({ kind: "skill", id: "triage", source: "core" }),
        );
        const runtime = JSON.parse(run("rt", "list", "--json"));
        expect(runtime.ok).toBe(true);
        expect(runtime.data.map((row: { primitive: string }) => row.primitive)).toEqual([
          "status",
          "changes",
          "logs",
          "query",
          "metrics",
        ]);
        expect(runtime.data.filter((row: { status: string }) => row.status === "unconfigured")).toHaveLength(
          4,
        );
        const changes = JSON.parse(run("rt", "changes", "--json"));
        expect(changes.data).toMatchObject({ repo: ".", git: { to_sha: sha } });
      }

      s.privateFile(
        config,
        stringify({ ...priorCfg, extensions: { ...priorCfg.extensions, skills: { triage: custom } } }),
      );
      sync();
      sync();
      expect(skill().source).not.toBe("core");
      expect(skill().value.body.trim()).toBe("Read private fixture logs.");
      expect(s.read(triagePath)).toContain("Read private fixture logs.");
      s.privateFile(config, originalConfig);
      sync();
      expect(skill().source).toBe("core");
      expect(s.read(triagePath)).toBe(core);
      expect(readFileSync(privateSkill, "utf8")).toBe(privateText);

      if (version === "0.6.2") {
        const bugfix = ".agents/skills/bugfix/SKILL.md";
        const before = readFileSync(join(historical, "core", bugfix), "utf8").split("\n");
        // Keep the v0.6.3 one-line change assertion tied to that release.
        const v063 = historicalKit(s, "0.6.3");
        const after = readFileSync(join(v063, "core", bugfix), "utf8").split("\n");
        expect(after).toHaveLength(before.length);
        const changed = before.flatMap((line, index) => (line === after[index] ? [] : [index]));
        expect(changed).toHaveLength(1);
        expect(before[changed[0]]).toMatch(/只读诊断|read.only diagnosis/i);
        expect(after[changed[0]]).toMatch(/只读诊断|read.only diagnosis/i);

        const current = s.read(bugfix);
        expect(current).toMatch(/forge rt list --json[^\n]*(?:只读|read.only)/i);
        expect(current).toMatch(/forge instance list --json[^\n]*(?:只读|read.only)[^\n]*forge instance run/);
      }
    } finally {
      s.cleanup();
      expect(existsSync(s.root)).toBe(false);
    }
  }, 65_000);
