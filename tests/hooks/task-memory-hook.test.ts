import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import type { Sandbox } from "../helpers/sandbox";
import {
  configureReceipts,
  fixtureSecret,
  memoryFixture,
  openChildNoRepos,
  recordReceipt,
  safeOutput,
  syncFixturePr,
} from "../ledger/memory-fixture";
import { candidateCli, childSession, parentSession, withParentFixture } from "../ledger/parent-fixture";

const coreHeader = "[Workbench Post-Compact Rules]";
const localHeader = "[Workbench Local Rules (AGENTS.local.md)]";
const ledgerHeader = "[Workbench Active Task Ledgers]";
const timeout = 50_000;

function invokeHook(s: Sandbox, input: Record<string, unknown> | string, cwd = s.work) {
  const result = Bun.spawnSync([process.execPath, candidateCli, "ledger-hook"], {
    cwd,
    env: s.env,
    stdin: Buffer.from(typeof input === "string" ? input : JSON.stringify({ cwd, ...input })),
    timeout: 12_000,
  });
  const out = new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
  expect(result.exitCode, result.stderr.toString() + out).toBe(0);
  return out;
}

function start(s: Sandbox, session_id?: string) {
  const out = invokeHook(s, { hook_event_name: "SessionStart", source: "startup", session_id });
  if (!out.trim()) return "";
  const parsed = JSON.parse(out);
  expect(parsed).toEqual({
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: expect.any(String) },
  });
  return parsed.hookSpecificOutput.additionalContext as string;
}

function compact(s: Sandbox, session_id?: string) {
  const parsed = JSON.parse(invokeHook(s, { hook_event_name: "PostCompact", trigger: "auto", session_id }));
  expect(parsed).toEqual({ systemMessage: expect.any(String) });
  return parsed.systemMessage as string;
}

function compactParts(message: string) {
  return message.split(/\n\n(?=\[Workbench )/);
}

test(
  "H01 real SessionStart and PostCompact share focused live memory and retain their signal fields",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const parent = "parent-live";
      const child = "child-live";
      const closed = "child-ready";
      const handed = "handed-aside";
      const app = f.repo("app");
      const branch = "feature/live";
      app.git("switch", "-c", branch);
      const head = app.commit(branch, "parent-candidate");
      f.open(parentSession, parent, "local", "--title", `Active review ${fixtureSecret}`);
      f.open(childSession, child, "local", "--parent", parent, "--title", "Active follow-up");
      openChildNoRepos(f, closed, parent);
      f.ledger(
        parentSession,
        "attach",
        parent,
        "--repo",
        app.name,
        "--branch",
        branch,
        "--base",
        app.base,
        "--head",
        head,
      );
      f.completeEvidence(parentSession, parent, app, branch);
      configureReceipts(f.s);
      recordReceipt(f, parent, { repo: app.name, branch, head }, "fat", "Current FAT approval");
      f.ledger(
        parentSession,
        "decide",
        parent,
        "--key",
        "checks",
        "--summary",
        `Run the contract ${fixtureSecret}`,
      );
      f.ledger(parentSession, "blocker", parent, "open", "--id", "B-INPUT", "--summary", "Waiting for input");

      const other = f.repo("other");
      const handedBranch = "feature/handoff";
      other.git("switch", "-c", handedBranch);
      const handedHead = other.commit(handedBranch, "handoff-candidate");
      f.open(parentSession, handed, "pr");
      f.ledger(
        parentSession,
        "attach",
        handed,
        "--repo",
        other.name,
        "--branch",
        handedBranch,
        "--base",
        other.base,
        "--head",
        handedHead,
      );
      f.completeEvidence(parentSession, handed, other, handedBranch);
      recordReceipt(
        f,
        handed,
        { repo: other.name, branch: handedBranch, head: handedHead },
        "fat",
        "Handoff FAT receipt",
      );
      syncFixturePr(f, handed, other.name, handedBranch, handedHead);
      f.ledger(parentSession, "handoff", handed);
      expect(m.currentCache(handed).task.status).toBe("HANDED_OFF");

      const local = "Use the project check and retain the receipt.";
      f.s.privateFile("AGENTS.local.md", local);
      const forged = "FORGED-MEMORY-CACHE";
      f.s.privateFile(m.memoryPath(parent), forged);
      f.s.privateFile(m.memoryPath(handed), forged);
      const unbound = start(f.s);
      expect(unbound.split("\n")).toContain(
        "- handed-aside (HANDED_OFF): handed-aside [other:feature/handoff]",
      );
      for (const marker of [
        "Run the contract",
        "Current FAT approval",
        "Handoff FAT receipt",
        "## Specification",
        "quality",
      ]) {
        expect(unbound).not.toContain(marker);
      }
      const startSection = start(f.s, parentSession);
      const compactMessage = compact(f.s, parentSession);
      const [core, localSection, memory, ...extras] = compactParts(compactMessage);
      expect(extras).toEqual([]);
      expect(core).toStartWith(coreHeader + "\n");
      expect(localSection).toBe(localHeader + "\n" + local);
      expect(memory).toBe(startSection);
      expect(memory).toStartWith(ledgerHeader + "\n");
      expect(memory.indexOf("# Task " + parent)).toBeLessThan(memory.indexOf("- " + child));
      for (const marker of [
        "Active review",
        child,
        closed,
        handed,
        "Run the contract",
        "B-INPUT",
        "Waiting for input",
        "app:feature/live",
        "quality",
        "Current FAT approval",
      ])
        expect(memory).toContain(marker);
      expect(memory).toMatch(/HANDED_OFF|handoffs awaiting release/i);
      expect(memory).toMatch(/verify|verification|验证/i);
      expect(memory).toMatch(/absorb|待吸收/i);
      expect(memory).not.toContain(forged);
      safeOutput(startSection);
      safeOutput(compactMessage);
      expect(m.cache(parent).toString()).toBe(forged);
    }),
  timeout,
);

test(
  "H02 large focused hook memory and local guidance stay within independent UTF-8 budgets",
  () =>
    withParentFixture((f) => {
      const local =
        "Local rule sentinel\n" + "规".repeat(5450) + " " + fixtureSecret + " " + "引".repeat(500);
      f.s.privateFile("AGENTS.local.md", local);
      f.open(
        parentSession,
        "large-root",
        "local",
        "--title",
        `会话交接 ${fixtureSecret} ${"字".repeat(700)}`,
      );
      f.ledger(
        parentSession,
        "decide",
        "large-root",
        "--key",
        "limit",
        "--summary",
        `决定 ${fixtureSecret} ${"景".repeat(800)}`,
      );
      for (let index = 0; index < 11; index++) {
        f.open(
          childSession,
          `crowd-${String(index).padStart(2, "0")}`,
          "local",
          "--parent",
          "large-root",
          "--title",
          `独立说明 ${fixtureSecret} ${"字".repeat(500)}`,
        );
      }
      const startSection = start(f.s, parentSession);
      const compactMessage = compact(f.s, parentSession);
      const [core, localSection, memory] = compactParts(compactMessage);
      expect(core).toStartWith(coreHeader + "\n");
      expect(localSection).toStartWith(localHeader + "\nLocal rule sentinel");
      expect(memory).toBe(startSection);
      expect(memory).toStartWith(ledgerHeader + "\n");
      expect(memory).toContain("large-root");
      const visible = new Set(memory.match(/crowd-\d{2}/g));
      expect(visible.size).toBeGreaterThan(0);
      expect(visible.size).toBeLessThanOrEqual(8);
      expect(memory.indexOf("large-root")).toBeLessThan(memory.indexOf([...visible][0]));
      expect(memory).toMatch(/余|省略|omitt|more|remaining/i);
      expect(memory).toMatch(/ledger list/);
      expect(memory).toMatch(/ledger memory/);
      expect(Buffer.byteLength(memory)).toBeLessThanOrEqual(4096);
      expect(Buffer.byteLength(localSection.slice(localHeader.length + 1))).toBeLessThanOrEqual(16_384);
      expect(Buffer.byteLength(compactMessage)).toBeLessThanOrEqual(24_576);
      safeOutput(startSection);
      safeOutput(compactMessage);
      expect(compactMessage).not.toMatch(/ghp_(?:F(?:a(?:k(?:e)?)?)?)?/);

      const config = parse(f.s.read(".workbench/workbench.yaml"));
      config.ledger.enabled = false;
      f.s.privateFile(".workbench/workbench.yaml", stringify(config));
      f.s.privateFile("AGENTS.local.md", "Retain this valid local rule.");
      expect(start(f.s)).toBe("");
      expect(compactParts(compact(f.s))).toEqual([
        expect.stringContaining(coreHeader),
        localHeader + "\nRetain this valid local rule.",
      ]);
    }),
  timeout,
);

test(
  "H02 real hooks preserve the empty-workbench envelope and local rules",
  () =>
    withParentFixture((f) => {
      f.open(parentSession, "done-task");
      f.ledger(parentSession, "cancel", "done-task", "--reason", "Nothing remains");
      f.s.privateFile("AGENTS.local.md", "Keep this local rule.");
      expect(start(f.s)).toBe("");
      expect(compactParts(compact(f.s))).toEqual([
        expect.stringContaining(coreHeader),
        localHeader + "\nKeep this local rule.",
      ]);
    }),
  timeout,
);

test(
  "H03 owned PostToolUse records once, refreshes related tasks and fails open with sanitized diagnostics",
  () =>
    withParentFixture((f) => {
      const m = memoryFixture(f);
      const parent = "hook-owner";
      const child = "hook-child";
      const app = f.repo("app");
      const branch = "feature/hook-short";
      app.git("switch", "-c", branch);
      f.open(parentSession, parent);
      f.open(childSession, child, "local", "--parent", parent);
      f.ledger(
        childSession,
        "attach",
        child,
        "--repo",
        app.name,
        "--branch",
        branch,
        "--base",
        app.base,
        "--head",
        app.base,
      );
      f.open(parentSession, "unaffected-hook-task");
      const unaffected = m.cache("unaffected-hook-task");
      const commitMessage = `Capture the fixture ${fixtureSecret}`;
      const command = `git commit -m '${commitMessage}'`;
      const post = (id: string, shellCommand = command, code = 0) =>
        invokeHook(
          f.s,
          {
            hook_event_name: "PostToolUse",
            session_id: childSession,
            tool_name: "Bash",
            tool_use_id: id,
            tool_input: { command: shellCommand },
            tool_response: { exit_code: code, output: "RAW-RESULT-SENTINEL " + fixtureSecret },
          },
          app.dir,
        );
      const initial = f.status(child);
      writeFileSync(join(app.dir, "captured.txt"), "candidate content\n");
      app.git("add", "--", "captured.txt");
      app.git("commit", "-m", commitMessage);
      const head = app.branchHead(branch);
      f.s.privateFile(m.memoryPath(parent), "parent cache had stale content");
      expect(post("owned-commit")).toBe("");
      const after = f.status(child);
      expect(after.events.slice(initial.events.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: head },
      ]);
      expect(after.repos).toMatchObject([{ head_sha: head }]);
      const current = m.currentCache(child);
      expect(current.repos).toMatchObject([{ head_sha: head }]);
      expect(current.repos[0].verification.freshness).toBe("missing");
      expect(JSON.stringify(current)).not.toMatch(/git commit|RAW-RESULT-SENTINEL/);
      safeOutput(JSON.stringify(current));
      m.currentCache(parent);
      expect(m.cache("unaffected-hook-task")).toEqual(unaffected);

      const committed = snapshot(f.s.work);
      const parentBytes = m.cache(parent);
      const childBytes = m.cache(child);
      expect(post("owned-commit")).toBe("");
      expect(snapshot(f.s.work)).toEqual(committed);
      f.s.privateFile(m.memoryPath(parent), "parent cache marker");
      f.s.privateFile(m.memoryPath(child), "child cache marker");
      app.git("switch", "-c", "feature/unowned", "main");
      app.commit("feature/unowned", "unowned-change");
      expect(post("unowned-branch", "git commit -m unowned-change")).toBe("");
      app.git("switch", branch);
      const failed = f.s.run(["git", "-C", app.dir, "commit", "-m", "failed"]);
      expect(failed.code).not.toBe(0);
      expect(post("failed-commit", "git commit -m failed", failed.code!)).toBe("");
      expect(post("unrelated-command", "printf harmless")).toBe("");
      expect(snapshot(f.s.work)).toEqual(committed);
      expect(m.cache(parent).toString()).toBe("parent cache marker");
      expect(m.cache(child).toString()).toBe("child cache marker");
      m.query(parent, "--refresh");
      m.query(child, "--refresh");
      expect(m.cache(parent)).toEqual(parentBytes);
      expect(m.cache(child)).toEqual(childBytes);

      const log = join(f.s.work, ".workbench/ledger/hook-errors.log");
      const readLog = () => {
        const data = readFileSync(log, "utf8");
        expect(data).toMatch(/ledger-hook/);
        expect(data).not.toMatch(/git commit|RAW-RESULT-SENTINEL/);
        safeOutput(data);
        return data;
      };
      expect(invokeHook(f.s, `{ malformed ${fixtureSecret}`)).toBe("");
      const parseDiagnostic = readLog();
      expect(parseDiagnostic).toMatch(/JSON|parse|input|解析/i);

      const database = join(dirname(log), "ledger.sqlite");
      renameSync(database, `${database}-saved`);
      mkdirSync(database);
      try {
        expect(post("fast-path", "printf harmless")).toBe("");
        expect(readLog()).toBe(parseDiagnostic);
        expect(start(f.s)).toBe("");
        const readDiagnostic = readLog();
        expect(readDiagnostic.length).toBeGreaterThan(parseDiagnostic.length);
        expect(compact(f.s)).toContain(coreHeader);
      } finally {
        rmSync(database, { recursive: true });
        renameSync(`${database}-saved`, database);
      }

      const second = app.commit(branch, "refresh-failure");
      const db = new Database(database);
      try {
        db.exec(
          `CREATE TRIGGER fixture_hook_error BEFORE INSERT ON events
           WHEN NEW.event_type='COMMIT_RECORDED' BEGIN
             SELECT RAISE(ABORT,'injected hook failure ${fixtureSecret}');
           END`,
        );
        expect(post("cache-failure", "git commit -m refresh-failure")).toBe("");
        expect(readLog()).toMatch(/PostToolUse.*(?:fail|error)|PostToolUse.*失败/i);
        expect(f.status(child).events).toEqual(after.events);
        expect(m.cache(child)).toEqual(childBytes);
      } finally {
        db.exec("DROP TRIGGER fixture_hook_error");
        db.close();
      }
      const runDir = dirname(join(f.s.work, m.memoryPath(child)));
      renameSync(runDir, `${runDir}-saved`);
      writeFileSync(runDir, "block cache creation");
      try {
        const before = readLog();
        expect(post("cache-failure", "git commit -m refresh-failure")).toBe("");
        expect(readLog().length).toBeGreaterThan(before.length);
        expect(m.query(child).repos).toMatchObject([{ head_sha: second }]);
        expect(f.status(child).events.slice(after.events.length)).toMatchObject([
          { event_type: "COMMIT_RECORDED", sha: second },
        ]);
      } finally {
        rmSync(runDir);
        renameSync(`${runDir}-saved`, runDir);
      }
      expect(m.cache(child)).toEqual(childBytes);
      m.query(child, "--refresh");
      expect(m.currentCache(child).repos).toMatchObject([{ head_sha: second }]);

      rmSync(log);
      mkdirSync(log);
      expect(invokeHook(f.s, "{ invalid")).toBe("");
      expect(existsSync(log)).toBe(true);
    }),
  timeout,
);
