import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { formatCompactSessionContext } from "../../src/hooks/post-compact";
import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { reviewSession } from "../helpers/review-session";
import { candidateCli, parentSession, withParentFixture } from "./parent-fixture";

type Fixture = Parameters<Parameters<typeof withParentFixture>[0]>[0];
const rules = "Local fixture rules. " + "复核冻结规格。".repeat(68);
const recent = Array.from({ length: 8 }, (_, i) => "Decision number " + (i + 1));

function prepare(f: Fixture, id: string, repoName: string) {
  f.open(parentSession, id, "local", "--depth", "full");
  const repo = f.repo(repoName);
  const branch = "topic/compact";
  repo.git("switch", "-c", branch);
  writeFileSync(join(repo.dir, "contract.ts"), "process.exit(1);\n");
  repo.git("add", "--", "contract.ts");
  repo.git("commit", "-m", "Failing candidate");
  const head = repo.branchHead(branch);
  f.ledger(
    parentSession,
    "attach",
    id,
    "--repo",
    repoName,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
  );
  const dir = ".workbench/specs/" + id;
  const spec = [
    "# 压缩预算测试",
    "- INV-1 " + id + " core invariant",
    ...Array.from({ length: 6 }, (_, i) => "- INV-" + (i + 2) + " " + "详细规则".repeat(60)),
    "## Assumptions & Missing Inputs",
    "- NONE",
    "",
  ].join("\n");
  f.s.privateFile(dir + "/ssot.md", spec);
  f.s.privateFile(dir + "/tech-spec.md", "Technical design\n");
  f.s.privateFile(dir + "/test-spec.md", "Acceptance\n");
  confirmFixtureSpec(f.s.work, id, parentSession);
  f.ledger(parentSession, "freeze", id);
  f.ledger(parentSession, "blocker", id, "open", "--id", "B-" + id, "--summary", "Unresolved blocker");
  const report = f.s.privateFile(".workbench/runs/" + id + "/quality.md", "Blocked review\n");
  f.ledger(
    parentSession,
    "review-record",
    id,
    "--repo",
    repoName,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
    "--role",
    "quality",
    "--status",
    "blocked",
    "--risk",
    "L1",
    "--summary",
    "Blocked review",
    "--report",
    report,
    "--session-id",
    reviewSession(id + "-reviewer"),
  );
  const result = f.invoke(
    candidateCli,
    parentSession,
    ["verify", "--task", id, "--repo", repoName, "--mode", "all"],
    repo.dir,
  );
  expect(result.code).not.toBe(0);
  expect(JSON.parse(result.out)).toMatchObject({ ok: false, head, results: [{ exit_code: 1 }] });
  return head;
}

function decide(f: Fixture, id: string, index: number) {
  f.ledger(parentSession, "decide", id, "--key", "d" + index, "--summary", recent[index - 1]);
}

function relay(f: Fixture, id: string) {
  f.ledger(
    parentSession,
    "relay",
    id,
    "--summary",
    "Prior progress " + "详细进度".repeat(40),
    "--next",
    "forge ledger memory " + id,
  );
}

function read(f: Fixture) {
  const context = formatCompactSessionContext(f.s.work, true, { sessionId: parentSession, cwd: f.s.work });
  expect(Buffer.byteLength(context)).toBeLessThanOrEqual(4500);
  expect(context).toContain(rules);
  expect(context).not.toContain("\uFFFD");
  return context;
}

function assertCore(view: string, id: string, head: string) {
  expect(view).toContain(id + " core invariant");
  expect(view).toContain("SSOT confirmed");
  expect(view).toContain(head.slice(0, 8));
  expect(view).toMatch(/Review quality blocked/);
  expect(view).toMatch(/Verify[^\n]*fail/);
  expect(view).toContain("B-" + id);
}

test("marked local rules preserve core failures and recent decisions ahead of relay details", async () => {
  await withParentFixture((f) => {
    f.s.privateFile(
      "AGENTS.local.md",
      "<!-- forge:compact-start -->\n" + rules + "\n<!-- forge:compact-end -->",
    );
    const id = "compact-first";
    const head = prepare(f, id, "app");
    for (let i = 1; i <= 7; i++) decide(f, id, i);
    const noRelay = read(f);
    relay(f, id);
    const fresh = read(f);
    assertCore(fresh, id, head);
    const visible = recent.slice(0, 7).filter((summary) => noRelay.includes(summary));
    expect(visible.length).toBeGreaterThanOrEqual(3);
    for (const summary of visible) expect(fresh).toContain(summary);

    decide(f, id, 8);
    const stale = read(f);
    assertCore(stale, id, head);
    expect(stale).toContain("[STALE]");
    expect(stale).not.toContain("Prior progress");
    for (const summary of recent.slice(-3)) expect(stale).toContain(summary);
    expect(stale.indexOf(recent[7])).toBeLessThan(stale.indexOf(recent[6]));
    expect(stale.indexOf(recent[6])).toBeLessThan(stale.indexOf(recent[5]));

    const second = "compact-second";
    const secondHead = prepare(f, second, "other");
    decide(f, second, 1);
    const both = read(f);
    for (const [task, sha, decision] of [
      [id, head, recent[7]],
      [second, secondHead, recent[0]],
    ]) {
      const view = both.split("# Task " + task)[1]?.split("# Task ")[0] ?? "";
      assertCore(view, task, sha);
      expect(view).toContain(decision);
      if (task === id) expect(view).toContain("[STALE]");
    }
  });
}, 60_000);
