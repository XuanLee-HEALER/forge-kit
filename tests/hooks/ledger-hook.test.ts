import { isolateHome } from "../helpers/hermetic";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../../src/git/git";
import { Ledger } from "../../src/ledger/ledger";
import { classifyPostToolEvidence, handleLedgerHook } from "../../src/hooks/ledger-hook";
import { containsPrivateName } from "../helpers/private-names";

isolateHome();

let wb: string;
let repoDir: string;

const coreHeader = "[Workbench Post-Compact Rules]";
const localHeader = "[Workbench Local Rules (AGENTS.local.md)]";
const ledgerHeader = "[Workbench Active Task Ledgers]";
const localRules = "Use the project check before delivery.\n\nKeep local logs in the workbench.";

function compactSections(message: string) {
  return message.split(/\n\n(?=\[Workbench )/);
}

function compactMessage() {
  const result = handleLedgerHook(wb, { hook_event_name: "PostCompact", cwd: repoDir, trigger: "auto" });
  expect(result.recorded).toBe(0);
  return result.compactMessage ?? "";
}

function sessionStart() {
  return handleLedgerHook(wb, { hook_event_name: "SessionStart", cwd: repoDir, source: "startup" });
}

function postToolCommit() {
  return handleLedgerHook(wb, {
    hook_event_name: "PostToolUse",
    cwd: repoDir,
    tool_name: "Bash",
    tool_use_id: "commit-id",
    tool_input: { command: "git commit -m update" },
    tool_response: { exit_code: 0, output: "" },
  });
}

let savedPath: string | undefined;
beforeEach(() => {
  wb = mkdtempSync(join(tmpdir(), "forge-lhook-test-"));
  const bin = join(wb, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
set -eu
[ "$1" = pr ] && [ "$2" = view ]
branch=$(git branch --show-current)
case "$3" in */pull/99) branch=feat/other;; esac
sha=$(git rev-parse "$branch")
printf '{"url":"%s","headRefName":"%s","headRefOid":"%s","state":"OPEN","isCrossRepository":false,"headRepository":{"name":"svc"},"headRepositoryOwner":{"login":"acme"}}' "$3" "$branch" "\${TEST_GH_REMOTE_OID:-$sha}"`,
    { mode: 0o755 },
  );
  savedPath = process.env.PATH;
  process.env.PATH = bin + ":" + savedPath;
  mkdirSync(join(wb, ".workbench", "ledger"), { recursive: true });
  writeFileSync(join(wb, ".workbench", "workbench.yaml"), `name: "hook-wb"\nrepos:\n  - svc\n`);
  repoDir = join(wb, "svc");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(repoDir, "tests"));
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.email", "dev@example.com"]);
  runGit(repoDir, ["config", "user.name", "Dev"]);
  writeFileSync(join(repoDir, "a.txt"), "v1\n");
  runGit(repoDir, ["add", "a.txt"]);
  runGit(repoDir, ["commit", "-m", "chore: init"]);
  runGit(repoDir, ["checkout", "-b", "feat/work"]);

  const head = runGit(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
  const ledger = new Ledger(wb);
  ledger.openTask({
    task_id: "20261121-work",
    title: "Hook auto-evidence",
    endpoint: "pr",
    depth: "full",
    repo: "svc",
    branch: "feat/work",
    base_sha: head,
    head_sha: head,
  });
  ledger.closeDb();
});

afterEach(() => {
  process.env.PATH = savedPath;
  rmSync(wb, { recursive: true, force: true });
});

describe("Ledger Passive Hooks (PostToolUse / SessionStart / PostCompact)", () => {
  test("only commit and verified PR commands are observed", () => {
    for (const command of [
      "bun test",
      "make build",
      "tsc",
      "hurl suite.hurl",
      "review-quality",
      "codex review",
      "echo git commit",
      "git commit --dry-run",
      "git commit --short",
    ]) {
      expect(classifyPostToolEvidence(command, repoDir, 0, "")).toEqual([]);
    }
    for (const header of ["set -e", "set -eu", "set -euo pipefail", "set -o errexit"]) {
      expect(classifyPostToolEvidence(header + "\ngit commit -m docs", repoDir, 0, "")[0]?.kind).toBe(
        "commit",
      );
    }
    expect(
      classifyPostToolEvidence("set -e\ngit commit -m docs\ngit rev-parse HEAD", repoDir, 0, "")[0]?.kind,
    ).toBe("commit");
    expect(
      classifyPostToolEvidence("set -e\ngit commit -m docs && echo committed\ngit status", repoDir, 0, ""),
    ).toEqual([]);
    expect(
      classifyPostToolEvidence("set -e\ngit add missing && git commit -m docs\ntrue", repoDir, 0, ""),
    ).toEqual([]);
    for (const suffix of ["git status", "git rev-parse HEAD", "git log -1", "echo done", "true"]) {
      expect(classifyPostToolEvidence("git commit -m docs && " + suffix, repoDir, 0, "")[0]?.kind).toBe(
        "commit",
      );
    }
    const command =
      "set -e\ngit add note.md && git commit -m update && git rev-parse HEAD && git status --short";
    expect(classifyPostToolEvidence(command, repoDir, 1, "")).toEqual([]);
    const ledger = new Ledger(wb);
    ledger.addExemption({ repo: "svc", branch: "feat/work", reason: "documentation" });
    writeFileSync(join(repoDir, "note.md"), "updated\n");
    expect(runGit(repoDir, ["add", "note.md"]).code).toBe(0);
    expect(runGit(repoDir, ["commit", "-m", "update"]).code).toBe(0);
    const head = runGit(repoDir, ["rev-parse", "HEAD"]).stdout.trim();
    expect(
      handleLedgerHook(wb, {
        hook_event_name: "PostToolUse",
        cwd: repoDir,
        tool_name: "Bash",
        tool_use_id: "commit-id",
        tool_input: { command },
        tool_response: { exit_code: 0, output: "" },
      }).recorded,
    ).toBe(1);
    expect(ledger.findActiveExemption("svc", "feat/work")?.head_sha).toBe(head);
    const event = ledger.getTaskEvents("20261121-work").at(-1)!;
    expect(event.sha).toBe(head);
    expect(JSON.parse(event.payload_json)).toMatchObject({ kind: "commit", source: "hook" });
    ledger.closeDb();
  });

  test("matches enterprise PR evidence against the effective GH_HOST and GH_REPO", () => {
    runGit(repoDir, ["remote", "add", "origin", "https://ghe.example/acme/svc.git"]);
    const record = (args: string, host = "ghe.example") =>
      handleLedgerHook(wb, {
        hook_event_name: "PostToolUse",
        cwd: repoDir,
        tool_name: "exec_command",
        tool_use_id: args,
        tool_input: { command: args + " -t demo -b b", workdir: repoDir },
        tool_response: { exit_code: 0, output: `https://${host}/acme/svc/pull/77` },
      }).recorded;
    expect(record("GH_HOST=ghe.example gh -R acme/svc pr create")).toBe(1);
    expect(record("GH_HOST=ghe.example GH_REPO=acme/svc gh pr create")).toBe(1);
    expect(record("GH_HOST=github.com gh pr create")).toBe(0);
    expect(record("GH_REPO=ghe.example/other/svc gh pr create")).toBe(0);
    const config = join(wb, "gh-config");
    mkdirSync(config);
    writeFileSync(join(config, "hosts.yml"), "'GHE.EXAMPLE':\n  user: demo\n");
    expect(record(`GH_HOST= GH_CONFIG_DIR='${config}' gh -R acme/svc pr create`)).toBe(1);
    expect(record(`GH_HOST= GH_CONFIG_DIR='${config}' GH_REPO=acme/svc gh pr create`)).toBe(1);
    writeFileSync(join(config, "hosts.yml"), "ghe.example: {}\nghe-b.example: {}\n");
    const multiHost = `GH_HOST= GH_CONFIG_DIR='${config}' gh -R acme/svc pr create --draft`;
    expect(record(multiHost)).toBe(0);
    runGit(repoDir, ["remote", "set-url", "origin", "https://github.com/acme/svc.git"]);
    expect(record(multiHost, "github.com")).toBe(1);
    runGit(repoDir, ["remote", "set-url", "origin", "https://ghe/acme/svc.git"]);
    expect(record("GH_HOST=ghe gh -R acme/svc pr create", "ghe")).toBe(1);
  });

  test("records PR creation with persistent repo flags and verifies the URL port", () => {
    runGit(repoDir, ["remote", "add", "origin", "https://github.com:443/acme/svc.git"]);
    const record = (command: string, port: number, workdir = repoDir) =>
      handleLedgerHook(wb, {
        hook_event_name: "PostToolUse",
        cwd: workdir,
        tool_name: "exec_command",
        tool_use_id: command + port,
        tool_input: { command, workdir },
        tool_response: { exit_code: 0, output: `https://github.com:${port}/acme/svc/pull/42` },
      }).recorded;
    expect(record("gh -R acme/svc pr create -t demo -b b", 443)).toBe(1);
    expect(record("gh pr new -t demo -b b", 443)).toBe(1);
    expect(record("gh pr -R acme/svc create -t demo -b b", 443)).toBe(1);
    expect(record("env -Csvc gh pr create -t demo -b b", 443, wb)).toBe(1);
    runGit(repoDir, ["update-ref", "refs/remotes/origin/feat/work", "HEAD"]);
    process.env.TEST_GH_REMOTE_OID = "f".repeat(40);
    try {
      expect(record("gh pr create -t demo -b b", 443)).toBe(0);
    } finally {
      delete process.env.TEST_GH_REMOTE_OID;
    }
    expect(record("gh pr create -t demo -b b", 443)).toBe(1);
    runGit(repoDir, ["remote", "set-url", "origin", "https://github.com/acme/svc.git"]);
    expect(record("gh pr create -t demo -b b", 8443)).toBe(0);
  });

  test("a stalled PR lookup leaves the post-tool hook within budget and records no receipt", () => {
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/acme/svc.git"]);
    writeFileSync(join(wb, "bin/gh"), "#!/bin/sh\nexec sleep 15\n", { mode: 0o755 });
    const start = Date.now();
    const result = handleLedgerHook(wb, {
      hook_event_name: "PostToolUse",
      cwd: repoDir,
      tool_name: "exec_command",
      tool_input: { command: "gh pr create -t demo -b body", workdir: repoDir },
      tool_response: { exit_code: 0, output: "https://github.com/acme/svc/pull/42" },
    });
    expect(result.recorded).toBe(0);
    expect(Date.now() - start).toBeLessThan(5000);
  }, 15000);

  test("PostCompact emits core rules, local rules and the unchanged active ledger summary in order", () => {
    writeFileSync(join(wb, "AGENTS.local.md"), ` \n${localRules}\n \n`);
    const start = sessionStart();
    expect(start.recorded).toBe(0);
    expect(start.sessionContext).toStartWith(ledgerHeader + "\n");
    expect(start.sessionContext).toContain("20261121-work");
    expect(start.sessionContext).toContain("svc:feat/work");
    expect(start.sessionContext).not.toContain(coreHeader);
    expect(start.sessionContext).not.toContain(localHeader);
    expect(start.sessionContext).not.toContain(localRules);

    const hook = Bun.spawnSync(
      [process.execPath, join(import.meta.dir, "../../src/bin/cli.ts"), "ledger-hook"],
      {
        cwd: repoDir,
        stdin: Buffer.from(JSON.stringify({ hook_event_name: "PostCompact", cwd: repoDir, trigger: "auto" })),
      },
    );
    expect(hook.exitCode, hook.stderr.toString()).toBe(0);
    const parts = compactSections(JSON.parse(hook.stdout.toString()).systemMessage);
    expect(parts).toHaveLength(3);
    expect(parts[0]).toStartWith(coreHeader + "\n");
    expect(parts[1]).toBe(localHeader + "\n" + localRules);
    expect(parts[2]).toBe(start.sessionContext ?? "");
    for (const term of [
      ".workbench/specs/<task-id>/",
      "AGENTS.local.md",
      "scanner",
      "analyst",
      "implementer",
      "reviewer",
      'fork_turns="none"',
      "forge ledger readiness",
      "reviewer-simplify",
      "followup_task",
      "send_message",
      "H1..H2",
      "circuit_breaker.triggered: true",
      "rw-",
      "tech_stack",
      "git add -A",
      "stash",
      "reset",
      "checkout --",
      "restore",
      "commit --amend",
    ]) {
      expect(parts[0], term).toContain(term);
    }
    expect(containsPrivateName(parts[0])).toBe(false);
  });

  test("PostCompact omits absent, whitespace-only and directory local rules", () => {
    const localPath = join(wb, "AGENTS.local.md");
    const absent = compactMessage();
    const parts = compactSections(absent);
    expect(parts).toHaveLength(2);
    expect(parts[0]).toStartWith(coreHeader + "\n");
    expect(parts[1]).toBe(sessionStart().sessionContext ?? "");

    writeFileSync(localPath, " \n\t\n");
    expect(compactMessage()).toBe(absent);
    rmSync(localPath);
    mkdirSync(localPath);
    expect(compactMessage()).toBe(absent);
  });

  test("only PostCompact emits rules when the ledger is disabled", () => {
    appendFileSync(join(wb, ".workbench", "workbench.yaml"), "ledger:\n  enabled: false\n");
    writeFileSync(join(wb, "AGENTS.local.md"), localRules);

    const parts = compactSections(compactMessage());
    expect(parts).toHaveLength(2);
    expect(parts[0]).toStartWith(coreHeader + "\n");
    expect(parts[1]).toBe(localHeader + "\n" + localRules);
    expect(sessionStart()).toEqual({ recorded: 0 });
    expect(postToolCommit()).toEqual({ recorded: 0 });
  });

  test("only PostCompact emits rules when there are no open tasks", () => {
    const ledger = new Ledger(wb);
    try {
      ledger.cancelTask({ task_id: "20261121-work", reason: "fixture has no open task" });
    } finally {
      ledger.closeDb();
    }
    writeFileSync(join(wb, "AGENTS.local.md"), localRules);

    const parts = compactSections(compactMessage());
    expect(parts).toHaveLength(2);
    expect(parts[0]).toStartWith(coreHeader + "\n");
    expect(parts[1]).toBe(localHeader + "\n" + localRules);
    const start = sessionStart();
    expect(start.recorded).toBe(0);
    expect(start.sessionContext).toBeUndefined();
    expect(postToolCommit()).toEqual({ recorded: 0 });
  });

  test.each([
    { label: "a complete UTF-8 character", contents: "规".repeat(6000), prefix: undefined },
    {
      label: "the preceding newline when available",
      contents: "规".repeat(5000) + "\n" + "则".repeat(1000),
      prefix: "规".repeat(5000),
    },
  ])("PostCompact truncates local rules at $label and adds a notice", ({ contents, prefix }) => {
    writeFileSync(join(wb, "AGENTS.local.md"), contents);

    const message = compactMessage();
    const parts = compactSections(message);
    expect(parts).toHaveLength(3);
    expect(parts[1]).toStartWith(localHeader + "\n");
    expect(message).not.toContain("\uFFFD");
    const localSection = parts[1].slice(localHeader.length + 1);
    const [body, notice] = localSection.trimEnd().split(/\n+/);
    expect(body).toBe(prefix ?? contents.slice(0, body.length));
    expect(Buffer.byteLength(localSection, "utf8")).toBeLessThanOrEqual(16384);
    if (prefix === undefined) {
      // Three-byte characters can leave at most two free bytes after including the notice.
      expect(Buffer.byteLength(localSection, "utf8")).toBeGreaterThanOrEqual(16384 - 2);
    }
    expect(notice).toMatch(/截断|truncat/i);
    expect(notice).toContain("AGENTS.local.md");
    expect(parts[2]).toBe(sessionStart().sessionContext ?? "");
  });

  test("PostCompact accepts an internal local rules symlink and skips an external one", () => {
    const localPath = join(wb, "AGENTS.local.md");
    const internal = join(wb, "fixture-rules.md");
    const outside = mkdtempSync(wb + "-outside-");
    try {
      const absent = compactMessage();
      writeFileSync(internal, localRules);
      symlinkSync(internal, localPath);
      expect(compactSections(compactMessage())[1]).toBe(localHeader + "\n" + localRules);

      rmSync(localPath);
      const external = join(outside, "fixture-rules.md");
      writeFileSync(external, "EXTERNAL_RULES_FIXTURE");
      symlinkSync(external, localPath);
      expect(compactMessage()).toBe(absent);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
