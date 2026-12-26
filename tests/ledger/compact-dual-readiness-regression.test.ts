import { expect, test } from "bun:test";
import { formatCompactSessionContext } from "../../src/hooks/post-compact";
import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { parentSession, withParentFixture } from "./parent-fixture";

type Fixture = Parameters<Parameters<typeof withParentFixture>[0]>[0];
const recent = ["近期决定一", "近期决定二", "近期决定三"];
const guidance = "Run forge ledger readiness for the delivery decision.";
// Marked rules consume enough of the real SessionStart budget to leave about 635 bytes per focused task.
const rules = "Both local fixture rules. " + "复核冻结规格。".repeat(68);

function prepare(f: Fixture, id: string, repoName: string, stale: boolean) {
  f.open(parentSession, id, "local", "--depth", "full");
  const repo = f.repo(repoName);
  const branch = "topic/compact";
  repo.git("switch", "-c", branch);
  const head = repo.commit(branch, "candidate");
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
  const spec = `.workbench/specs/${id}`;
  f.s.privateFile(
    spec + "/ssot.md",
    `# Contract\n\n- INV-1 ${id} invariant\n\n## Assumptions & Missing Inputs\n- NONE\n`,
  );
  f.s.privateFile(spec + "/tech-spec.md", "Implementation\n");
  f.s.privateFile(spec + "/test-spec.md", "Acceptance\n");
  confirmFixtureSpec(f.s.work, id, parentSession);
  f.ledger(parentSession, "freeze", id);
  f.recordReviewAndVerify(parentSession, id, repo, branch);
  f.ledger(parentSession, "blocker", id, "open", "--id", `B-${id}`, "--summary", "Wait");

  const relay = () =>
    f.ledger(
      parentSession,
      "relay",
      id,
      "--summary",
      "Prior progress " + "详细进度".repeat(40),
      "--next",
      "Check delivery readiness",
    );
  if (stale) relay();
  for (let i = 1; i <= 5; i++) {
    f.ledger(
      parentSession,
      "decide",
      id,
      "--key",
      `old${i}`,
      "--summary",
      `Earlier decision ${i}: ` + "详细记录".repeat(stale ? 10 : 15),
    );
  }
  for (const [i, summary] of recent.entries()) {
    f.ledger(parentSession, "decide", id, "--key", `new${i}`, "--summary", summary);
  }
  if (!stale) relay();
  const memory = f.ledger(parentSession, "memory", id, "--json");
  expect(memory.relay.stale).toBe(stale);
  expect(memory.markdown).toContain("## Evidence details");
  return head;
}

test("dual focused tasks preserve delivery readiness ahead of older decisions and evidence details", async () => {
  await withParentFixture((f) => {
    f.s.privateFile(
      "AGENTS.local.md",
      `<!-- forge:compact-start -->\n${rules}\n<!-- forge:compact-end -->\n`,
    );
    const tasks = [
      { id: "compact-a", stale: true, head: prepare(f, "compact-a", "app", true) },
      { id: "compact-b", stale: false, head: prepare(f, "compact-b", "other", false) },
    ];
    const before = tasks.map(({ id }) => f.status(id).events);
    const context = formatCompactSessionContext(f.s.work, true, { sessionId: parentSession, cwd: f.s.work });
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(4500);
    expect(context).toContain(rules);
    expect(context).not.toContain("\uFFFD");
    const missingGuidance: string[] = [];
    for (const { id, stale, head } of tasks) {
      const view =
        context.split(`# Task ${id} · OPEN`)[1]?.split(/# Task |See forge ledger list --json/)[0] ?? "";
      expect(view).toContain(`${id} invariant`);
      expect(view).toContain("freeze #");
      expect(view).toContain("SSOT confirmed");
      expect(view).toContain(head.slice(0, 8));
      expect(view).toContain("Review quality pass");
      expect(view).toMatch(/Verify[^\n]*pass/);
      expect(view).toContain(`B-${id}`);
      for (const summary of recent) expect(view).toContain(summary);
      expect(view.indexOf(recent[2])).toBeLessThan(view.indexOf(recent[1]));
      expect(view.indexOf(recent[1])).toBeLessThan(view.indexOf(recent[0]));
      expect(view.includes("[STALE]")).toBe(stale);
      if (stale) expect(view).not.toContain("Prior progress");
      expect(view).toContain("Entries omitted");
      if (!view.includes(guidance)) missingGuidance.push(id);
    }
    expect(tasks.map(({ id }) => f.status(id).events)).toEqual(before);
    expect(missingGuidance).toEqual([]);
  });
}, 60_000);
