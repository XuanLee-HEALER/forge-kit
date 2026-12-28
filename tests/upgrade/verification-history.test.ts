import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

for (const explicit of [true, false]) {
  test("T08/E03 upgrade preserves v0.6.3 verification history and recovers " +
    (explicit ? "explicit" : "implicit") +
    " verification", () => {
    const s = sandbox();
    try {
      const previous = join(historicalKit(s, "0.6.3"), "bin/forge");
      s.ok([previous, "init", s.work]);
      expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe("0.6.3");
      const repo = join(s.work, "service");
      const trace = join(s.root, "command-runs");
      const tracked = ["package.json", "check.ts", "suite.test.ts"];
      mkdirSync(repo);
      writeFileSync(
        join(repo, "package.json"),
        JSON.stringify({ scripts: { check: "bun check.ts", test: "bun test" } }),
      );
      writeFileSync(
        join(repo, "check.ts"),
        `import {appendFileSync} from "node:fs"; appendFileSync(${JSON.stringify(trace)}, "static\\n");`,
      );
      writeFileSync(
        join(repo, "suite.test.ts"),
        `import {test,expect} from "bun:test";
import {appendFileSync} from "node:fs";
test("historic project suite", () => { appendFileSync(${JSON.stringify(trace)}, "suite\\n"); expect(2+2).toBe(4); });`,
      );
      const git = (...args: string[]) => s.git(repo, ...args).trim();
      git("init", "-b", "feature");
      git("config", "user.name", "Fixture");
      git("config", "user.email", "fixture@example.invalid");
      git("add", "--", ...tracked);
      git("commit", "-m", "project checks");
      const base = git("rev-parse", "HEAD");
      writeFileSync(join(repo, "revision.txt"), "review target");
      git("add", "--", "revision.txt");
      git("commit", "-m", "review target");
      const head = git("rev-parse", "HEAD");
      const configPath = join(s.work, ".workbench/workbench.yaml");
      const config = { ...parse(readFileSync(configPath, "utf8")), repos: ["service"] };
      const extensions = {
        actions: {
          check: { purpose: "verify", argv: ["bun", "check.ts"] },
          suite: { purpose: "verify", argv: ["bun", "test"] },
        },
        stages: { check: { action: "check" }, suite: { action: "suite" } },
        verification: { stages: ["check", "suite"] },
      };
      if (explicit) config.extensions = extensions;
      else delete config.extensions;
      writeFileSync(configPath, stringify(config));
      const configured = readFileSync(configPath);
      const tool = (...args: string[]) => s.run([s.forge, ...args]);
      const ok = (...args: string[]) => JSON.parse(s.ok([s.forge, ...args]));
      const ledger = (...args: string[]) => ok("ledger", ...args);
      const verify = ["verify", "--task", "upgrade", "--repo", "service"];
      const close = () => tool("ledger", "close", "upgrade", "--no-archive");
      const status = () => ledger("status", "--task", "upgrade", "--json");
      const verifyChain = () => expect(ledger("verify", "--task", "upgrade", "--json").ok).toBe(true);
      const receipts = () =>
        status().events.filter(
          (e: { event_type: string; payload_json: string }) =>
            e.event_type === "EVIDENCE_CAPTURED" && JSON.parse(e.payload_json).kind === "verify",
        );

      ledger(
        "open",
        "--id",
        "upgrade",
        "--title",
        "Verify after upgrade",
        "--repo",
        "service",
        "--branch",
        "feature",
        "--worktree",
        repo,
        "--base",
        base,
        "--head",
        head,
        "--endpoint",
        "local",
        "--depth",
        "targeted",
      );
      const scopePath = s.privateFile(
        ".workbench/specs/upgrade/scope.md",
        "Run the fixed checks on the reviewed fixture.",
      );
      const scope = readFileSync(scopePath);
      const freeze = ledger("freeze", "upgrade", "--lock-tests", "suite.test.ts").spec.freeze_seq;
      ledger(
        "review-record",
        "upgrade",
        "--repo",
        "service",
        "--branch",
        "feature",
        "--base",
        base,
        "--head",
        head,
        "--role",
        "quality",
        "--status",
        "pass",
        "--summary",
        "Review the unchanged project contract",
        "--report",
        s.privateFile(".workbench/runs/upgrade/report.md", "Reviewed the target revision."),
      );
      expect(ok(...verify)).toMatchObject({ ok: true, head });
      const [old] = receipts();
      expect(JSON.parse(old.payload_json)).toMatchObject({
        kind: "verify",
        status: "pass",
        source: "tool",
        meta: { freeze_seq: freeze },
      });
      expect(readFileSync(trace, "utf8")).toBe("static\nsuite\n");
      verifyChain();
      const { repos: bindings, spec: frozenSpec } = status();

      const candidate = releaseCLI(s);
      s.ok([candidate, "sync", s.work]);
      expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe(currentVersion);
      expect(readFileSync(configPath)).toEqual(configured);
      expect(readFileSync(scopePath)).toEqual(scope);
      expect(status()).toMatchObject({ repos: bindings, spec: frozenSpec });
      expect(receipts()).toEqual([old]);
      verifyChain();
      const readiness = tool("ledger", "readiness", "upgrade", "--repo", "service", "--json");
      expect(readiness.code).toBe(1);
      expect(JSON.parse(readiness.out)).toMatchObject({
        ready: false,
        missing: expect.arrayContaining([
          expect.stringContaining("forge verify --task upgrade --repo service"),
        ]),
        verification_hints: [
          expect.objectContaining({ repo: "service", prepare_configured: false, prepare_actions: [] }),
        ],
      });
      const rejected = close();
      expect(rejected.code).not.toBe(0);
      expect(rejected.err + rejected.out).toContain("forge verify --task upgrade --repo service");
      expect(status().task.status).toBe("OPEN");
      if (!explicit) {
        const doctor = ok("doctor", s.work, "--json");
        expect(doctor.issues).toContainEqual(
          expect.objectContaining({
            check: "verification",
            message: expect.stringContaining('No verification stages configured for repository "service"'),
          }),
        );
        const refused = tool(...verify);
        expect(refused.code).not.toBe(0);
        expect(refused.err + refused.out).toContain("No verification stages configured");
        expect(readFileSync(trace, "utf8")).toBe("static\nsuite\n");
        expect(
          receipts().filter((e: { payload_json: string }) => JSON.parse(e.payload_json).status === "pass"),
        ).toEqual([old]);
        writeFileSync(configPath, stringify({ ...config, extensions }));
      }
      expect(ok(...verify)).toMatchObject({ ok: true, head });
      expect(readFileSync(trace, "utf8")).toBe("static\nsuite\nstatic\nsuite\n");
      const newReceipt = JSON.parse(receipts().at(-1).payload_json);
      expect(newReceipt).toMatchObject({
        status: "pass",
        meta: { environment: "worktree", freeze_seq: freeze },
      });
      expect(newReceipt.meta.stages.map(({ stage }: { stage: string }) => stage)).toEqual(["check", "suite"]);
      expect(newReceipt.meta.policy_sha256).not.toBe(JSON.parse(old.payload_json).meta.policy_sha256);
      expect(receipts()).toContainEqual(old);
      const closed = close();
      expect(closed.code, closed.err + closed.out).toBe(0);
      expect(status().task.status).toBe("CLOSED");
      verifyChain();
    } finally {
      s.cleanup();
    }
  }, 45_000);
}
