import { expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { latestRelay } from "../../src/ledger/relay/relay-projection";
import { taskMemory } from "../../src/ledger/memory/memory";
import { activeMemoryTasks } from "../../src/ledger/domain-queries/hook-tasks";
import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { candidateCli, parentSession, withParentFixture } from "./parent-fixture";

const id = "compact-task";
const thread = "12345678-1234-4321-8123-123456789012";
const branch = "topic/compact";
type Fixture = Parameters<Parameters<typeof withParentFixture>[0]>[0];

function checkout(f: Fixture) {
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
  return { app, head };
}

function compact(f: Fixture, session_id?: string, hook_event_name = "SessionStart") {
  const result = Bun.spawnSync([process.execPath, candidateCli, "ledger-hook"], {
    cwd: f.s.work,
    env: f.s.env,
    stdin: Buffer.from(
      JSON.stringify({ hook_event_name, source: "compact", trigger: "auto", cwd: f.s.work, session_id }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = JSON.parse(result.stdout.toString());
  return (
    hook_event_name === "SessionStart" ? output.hookSpecificOutput.additionalContext : output.systemMessage
  ) as string;
}

test("T01 root evidence and verification writes carry their effective session and original attribution", async () => {
  await withParentFixture((f) => {
    f.open(parentSession, id);
    f.open("unrelated-session", "distractor");
    const { app, head } = checkout(f);
    f.freeze(parentSession, id);
    function run(args: string[], environment: Record<string, string> = { CODEX_THREAD_ID: thread }) {
      const result = Bun.spawnSync([process.execPath, candidateCli, ...args], {
        cwd: f.s.work,
        env: { ...f.s.env, ...environment },
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
    }
    function event() {
      const row = f.status(id).events.at(-1);
      expect(row.event_type).toBe("EVIDENCE_CAPTURED");
      return { ...row, payload: JSON.parse(row.payload_json) };
    }
    run(["ledger", "record", id, "--kind", "note", "--summary", "Root note"]);
    expect(event()).toMatchObject({
      session_id: thread,
      actor: "agent",
      payload: { kind: "note", source: "manual", summary: "Root note", status: "info" },
    });
    run([
      "ledger",
      "record",
      id,
      "--kind",
      "manual",
      "--status",
      "pass",
      "--repo",
      "app",
      "--branch",
      branch,
      "--sha",
      head,
      "--summary",
      "Manual witness",
    ]);
    expect(event()).toMatchObject({
      session_id: thread,
      actor: "agent",
      payload: { kind: "manual", source: "manual", summary: "Manual witness", status: "pass" },
    });
    run(["verify", "--task", id, "--repo", "app", "--mode", "all"]);
    expect(event()).toMatchObject({
      session_id: thread,
      actor: "tool",
      sha: head,
      payload: { kind: "verify", source: "tool", status: "pass" },
    });
    const reviewer = "abcdef12-1234-4321-8123-123456789012";
    const report = f.s.privateFile(".workbench/runs/" + id + "/review.md", "Independent review\n");
    run(
      [
        "ledger",
        "review-record",
        id,
        "--repo",
        "app",
        "--branch",
        branch,
        "--base",
        app.base,
        "--head",
        head,
        "--role",
        "quality",
        "--status",
        "pass",
        "--summary",
        "Independent review",
        "--report",
        report,
        "--session-id",
        reviewer,
      ],
      { CODEX_THREAD_ID: thread, FORGE_SESSION_ID: parentSession },
    );
    expect(event()).toMatchObject({
      session_id: reviewer,
      actor: "subagent",
      payload: { kind: "review", source: "subagent", status: "pass", meta: { session_id: reviewer } },
    });
    const ledger = new Ledger(f.s.work);
    try {
      expect(activeMemoryTasks(ledger.db, thread)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ task_id: id, session_match: 1 }),
          expect.objectContaining({ task_id: "distractor", session_match: 0 }),
        ]),
      );
      expect(activeMemoryTasks(ledger.db, null).every((task) => !task.session_match)).toBe(true);
    } finally {
      ledger.closeDb();
    }
    run(["ledger", "record", id, "--kind", "note", "--summary", "No session"], {});
    expect(event().session_id).toBeNull();
    expect(compact(f)).not.toContain("# Task " + id);
    expect(compact(f, thread)).toContain("# Task " + id);
  });
}, 60_000);

test("T02 relay staleness isolates ordered task events, freeze and bound/live HEAD changes", async () => {
  await withParentFixture((f) => {
    f.open(parentSession, id);
    f.open("other-thread", "other-task");
    const { app, head } = checkout(f);
    f.ledger(parentSession, "decide", id, "--key", "earlier", "--summary", "Earlier decision");
    const receipt = f.ledger(parentSession, "relay", id, "--summary", "Original relay", "--next", "Continue");
    const ledger = new Ledger(f.s.work);
    const query = () => taskMemory(ledger, id).relay!;
    const fresh = () => expect(query()).toMatchObject({ stale: false, stale_reasons: [] });
    function changed(reason: RegExp) {
      const relay = query();
      expect(relay.stale).toBe(true);
      expect(relay.stale_reasons.join(" ")).toMatch(reason);
      expect(query()).toEqual(relay);
      expect(new Set(relay.stale_reasons).size).toBe(relay.stale_reasons.length);
    }
    // Isolate independent projection inputs without forging CLI write preconditions.
    function isolated(run: () => void) {
      ledger.db.run("SAVEPOINT projection_fixture");
      try {
        run();
      } finally {
        ledger.db.run("ROLLBACK TO projection_fixture");
        ledger.db.run("RELEASE projection_fixture");
      }
      fresh();
    }
    function append(event_type: string, payload: Record<string, unknown> = {}, task_id = id) {
      return appendEventInTx(ledger.db, { task_id, event_type, actor: "human", session_id: thread, payload });
    }
    try {
      fresh();
      expect(query().freeze_seq).toBeNull();
      // Supply an independent current freeze projection with no intervening events.
      const differentFreeze = latestRelay(ledger, id, receipt.seq - 1)!;
      expect(differentFreeze.stale).toBe(true);
      expect(differentFreeze.stale_reasons).toHaveLength(1);
      expect(differentFreeze.stale_reasons[0]).toMatch(/freeze/i);
      for (const type of ["SPEC_AMENDED", "SPEC_CONFIRMED", "DECISION_LOCKED", "DECISION_SUPERSEDED"]) {
        isolated(() => {
          append(type, {
            scope: "requirement",
            reason: "Fixture",
            stale_stages: [],
            key: "fixture",
            summary: "Fixture decision",
          });
          changed(new RegExp(type, "i"));
        });
      }
      isolated(() => {
        append("SPEC_FROZEN");
        changed(/freeze/i);
        expect(query().stale_reasons.join(" ")).toMatch(/SPEC_FROZEN/i);
        // Hold the freeze projection equal to the relay to isolate the event predicate.
        const eventOnly = latestRelay(ledger, id, null)!;
        expect(eventOnly.stale).toBe(true);
        expect(eventOnly.stale_reasons).toHaveLength(1);
        expect(eventOnly.stale_reasons[0]).toMatch(/SPEC_FROZEN/i);
      });
      isolated(() => {
        append("DECISION_LOCKED", { key: "one", summary: "First" });
        append("DECISION_LOCKED", { key: "two", summary: "Second" });
        append("SPEC_AMENDED", { scope: "requirement", reason: "Fixture", stale_stages: [] });
        changed(/DECISION_LOCKED/i);
        expect(query().stale_reasons.join(" ")).toMatch(/SPEC_AMENDED/i);
      });
      isolated(() => {
        const { seq: _seq, stale: _stale, stale_reasons: _reasons, ...payload } = query();
        appendEventInTx(ledger.db, {
          task_id: id,
          event_type: "SESSION_RELAY_RECORDED",
          actor: "agent",
          ts: "2000-01-01T00:00:00Z",
          payload,
        });
        fresh();
      });
      isolated(() => {
        append("DECISION_LOCKED", { key: "other", summary: "Other task" }, "other-task");
        fresh();
      });
      isolated(() => {
        ledger.db.query("UPDATE task_repos SET head_sha=? WHERE task_id=?").run(app.base, id);
        changed(/head/i);
      });
      renameSync(join(app.dir, ".git"), join(app.dir, ".git-saved"));
      try {
        fresh();
      } finally {
        renameSync(join(app.dir, ".git-saved"), join(app.dir, ".git"));
      }
      const other = f.repo("other");
      other.git("commit", "--allow-empty", "-m", "Unrelated change");
      fresh();
      const newHead = app.commit(branch, "advance");
      changed(/head/i);
      expect(taskMemory(ledger, id).repos[0]).toMatchObject({ head_sha: head, live_head_sha: newHead });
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
        newHead,
      );
      f.ledger(parentSession, "relay", id, "--summary", "Replacement relay", "--next", "Continue anew");
      fresh();
      expect(ledger.getTaskEvents(id).find((event) => event.seq === receipt.seq)?.payload_json).toContain(
        "Original relay",
      );
    } finally {
      ledger.closeDb();
    }
  });
}, 60_000);

test("T03 compact reserves space for core state, recent full decisions and a short stale relay", async () => {
  await withParentFixture((f) => {
    f.open(parentSession, id, "local", "--depth", "full");
    const { app, head } = checkout(f);
    const spec = ".workbench/specs/" + id;
    f.s.privateFile(
      spec + "/ssot.md",
      "# Compact contract\n\n- INV-1 Durable core marker\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    f.s.privateFile(spec + "/tech-spec.md", "Implementation\n");
    f.s.privateFile(spec + "/test-spec.md", "Acceptance\n");
    confirmFixtureSpec(f.s.work, id, parentSession);
    f.ledger(parentSession, "freeze", id);
    f.recordReviewAndVerify(parentSession, id, app, branch);
    f.ledger(parentSession, "blocker", id, "open", "--id", "B-COMPACT", "--summary", "Visible blocker");
    const old = f.ledger(parentSession, "decide", id, "--key", "replace", "--summary", "Superseded marker");
    f.ledger(
      parentSession,
      "decide",
      id,
      "--key",
      "replace",
      "--summary",
      "First current marker",
      "--supersedes",
      String(old.seq),
    );
    f.ledger(parentSession, "decide", id, "--key", "second", "--summary", "Second current marker");
    const command = "forge ledger memory \\\n  compact-task   --json";
    f.ledger(parentSession, "relay", id, "--summary", "Fresh relay marker", "--next", command);
    const small = f.ledger(parentSession, "memory", id, "--json");
    expect(small.relay).toMatchObject({ stale: false, stale_reasons: [] });
    expect(small.decisions.map((row: { summary: string }) => row.summary)).toEqual([
      "First current marker",
      "Second current marker",
    ]);
    for (const view of [small.markdown, compact(f, parentSession)]) {
      for (const marker of [
        "Durable core marker",
        "SSOT confirmed",
        head,
        "Review quality pass",
        "Verify",
        "B-COMPACT",
        "Fresh relay marker",
        command,
      ])
        expect(view).toContain(marker);
      expect(view).toMatch(/Verify[^\n]*pass/);
      expect(view.indexOf("Second current marker")).toBeLessThan(view.indexOf("First current marker"));
      expect(view).not.toContain("Superseded marker");
    }
    f.ledger(parentSession, "decide", id, "--key", "large", "--summary", "Long marker " + "长".repeat(3000));
    const recent = ["Recent decision One", "Recent decision Two", "Recent decision Three"];
    for (const [index, summary] of recent.entries())
      f.ledger(parentSession, "decide", id, "--key", "recent-" + index, "--summary", summary);
    const live = app.commit(branch, "new-live-head");
    f.s.privateFile("AGENTS.local.md", "Local rule marker " + "规则".repeat(5000));
    const before = f.status(id).events;
    const markdown = f.ledger(parentSession, "memory", id, "--json").markdown;
    const headings = [
      "Specification",
      "Repositories",
      "Blockers",
      "Decisions",
      "Session Relay",
      "Evidence details",
    ];
    for (let i = 1; i < headings.length; i++) {
      expect(markdown.indexOf(headings[i])).toBeGreaterThan(markdown.indexOf(headings[i - 1]));
    }
    const relaySection = markdown.split("## Session Relay")[1]?.split("\n\n")[0] ?? "";
    expect(relaySection).toContain("[STALE]");
    expect(relaySection.split("\n").filter(Boolean).length).toBeLessThanOrEqual(2);
    for (const view of [markdown, compact(f, parentSession), compact(f, parentSession, "PostCompact")]) {
      for (const marker of ["Durable core marker", "SSOT confirmed", live, "B-COMPACT", "[STALE]", ...recent])
        expect(view).toContain(marker);
      expect(view).not.toContain("Fresh relay marker");
      expect(view).not.toContain(command);
      expect(view).not.toContain("Superseded marker");
      expect(view.indexOf(recent[2])).toBeLessThan(view.indexOf(recent[1]));
      expect(view.indexOf(recent[1])).toBeLessThan(view.indexOf(recent[0]));
    }
    const context = compact(f, parentSession);
    expect(Buffer.byteLength(context)).toBeLessThanOrEqual(4500);
    expect(context).not.toContain("\uFFFD");
    expect(context).toMatch(/省略|截断|omitt|truncat|…/i);
    expect(context).toMatch(/Local rule marker|AGENTS\.local\.md/);
    rmSync(join(f.s.work, "AGENTS.local.md"));
    expect(compact(f, parentSession)).toContain("[Workbench Post-Compact Rules]");
    expect(f.status(id).events).toEqual(before);
  });
}, 60_000);
