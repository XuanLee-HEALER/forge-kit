import { expect, test } from "bun:test";
import { formatCompactSessionContext } from "../../src/hooks/post-compact";
import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { parentSession, withParentFixture } from "./parent-fixture";

const guidance = "Run forge ledger readiness for the delivery decision.";

test("repository memory preserves the delivery decision lookup when fresh relay fills the byte budget", async () => {
  await withParentFixture((f) => {
    const id = "readiness-budget";
    const branch = "topic/readiness";
    const rules = "Marked local rules. " + "复核冻结规格。".repeat(60);
    f.s.privateFile(
      "AGENTS.local.md",
      `<!-- forge:compact-start -->\n${rules}\n<!-- forge:compact-end -->\n`,
    );
    f.open(parentSession, id, "local", "--depth", "full");
    const app = f.repo("app");
    app.git("switch", "-c", branch);
    const head = app.commit(branch, "candidate");
    f.ledger(
      parentSession,
      "attach",
      id,
      "--repo",
      "app",
      "--branch",
      branch,
      "--base",
      app.base,
      "--head",
      head,
    );
    const spec = `.workbench/specs/${id}`;
    f.s.privateFile(
      spec + "/ssot.md",
      "# Contract\n\n- INV-1 Readiness core invariant\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    f.s.privateFile(spec + "/tech-spec.md", "Implementation\n");
    f.s.privateFile(spec + "/test-spec.md", "Acceptance\n");
    confirmFixtureSpec(f.s.work, id, parentSession);
    f.ledger(parentSession, "freeze", id);
    f.recordReviewAndVerify(parentSession, id, app, branch);
    f.ledger(parentSession, "blocker", id, "open", "--id", "B-READINESS", "--summary", "Unresolved blocker");
    const recent = ["Recent decision One", "Recent decision Two", "Recent decision Three"];
    for (const [index, summary] of recent.entries()) {
      f.ledger(parentSession, "decide", id, "--key", `d${index}`, "--summary", summary);
    }
    const completed = Array.from(
      { length: 12 },
      (_, i) => `Completed slice ${i + 1} ` + "详细执行".repeat(35),
    );
    f.ledger(
      parentSession,
      "relay",
      id,
      "--summary",
      "Fresh progress",
      "--next",
      "Check delivery readiness",
      ...completed.flatMap((item) => ["--completed", item]),
    );
    const memory = f.ledger(parentSession, "memory", id, "--json");
    expect(memory.relay).toMatchObject({ stale: false, completed });
    const before = f.status(id).events;
    const markdown: string = memory.markdown;
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(4096);
    expect(markdown).toContain("Fresh progress");
    const compact = formatCompactSessionContext(f.s.work, true, { sessionId: parentSession, cwd: f.s.work });
    expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(4500);
    expect(compact).toContain(rules);
    for (const view of [markdown, compact]) {
      expect(view).toContain(guidance);
      expect(view).toContain("Readiness core invariant");
      expect(view).toContain("SSOT confirmed");
      expect(view).toContain(head.slice(0, 8));
      expect(view).toContain("Review quality pass");
      expect(view).toMatch(/Verify[^\n]*pass/);
      expect(view).toContain("B-READINESS");
      for (const summary of recent) expect(view).toContain(summary);
      expect(view.indexOf(recent[2])).toBeLessThan(view.indexOf(recent[1]));
      expect(view.indexOf(recent[1])).toBeLessThan(view.indexOf(recent[0]));
      expect(view).toContain("Entries omitted");
      expect(view).not.toContain("\uFFFD");
    }
    expect(f.status(id).events).toEqual(before);
  });
}, 60_000);
