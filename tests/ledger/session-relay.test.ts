import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { kit } from "../helpers/sandbox";
import { configureReceipts, fixtureSecret, recordReceipt, syncFixturePr } from "./memory-fixture";
import { candidateCli, type parentFixture, parentSession, withParentFixture } from "./parent-fixture";

type Fixture = ReturnType<typeof parentFixture>;
const id = "relay-task";
const branch = "feat/relay-task";
const items = (label: string) => ({
  summary: `${label} relay summary`,
  next: `${label} exact next step`,
  completed: [`${label} first complete`, `${label} second complete`],
  remaining: [`${label} first remaining`, `${label} second remaining`],
  risk: [`${label} first risk`, `${label} second risk`],
});

function relayArgs(label: string, summary = items(label).summary) {
  const fields = items(label);
  return [
    "--summary",
    summary,
    "--next",
    fields.next,
    ...fields.completed.flatMap((value) => ["--completed", value]),
    ...fields.remaining.flatMap((value) => ["--remaining", value]),
    ...fields.risk.flatMap((value) => ["--risk", value]),
  ];
}

function relayEvents(f: Fixture, task = id) {
  return f
    .status(task)
    .events.filter((event: { event_type: string }) => event.event_type === "SESSION_RELAY_RECORDED");
}

function relayCard(f: Fixture, task = id) {
  return f.s.read(`.workbench/runs/${task}/relay.md`);
}

function mount(f: Fixture, name: string) {
  const repo = f.repo(name);
  const cwd = join(f.s.work, name + "-checkout");
  repo.git("worktree", "add", "-b", branch, cwd, "main");
  const git = (...args: string[]) => f.s.git(cwd, ...args).trim();
  git("commit", "--allow-empty", "-m", "Task checkout candidate");
  const head = git("rev-parse", "HEAD");
  f.ledger(
    parentSession,
    "attach",
    id,
    "--repo",
    name,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
    "--worktree",
    cwd,
  );
  expect(repo.git("branch", "--show-current")).toBe("main");
  expect(repo.git("rev-parse", "HEAD")).not.toBe(head);
  return { cwd, git, snapshot: { repo: name, branch: git("branch", "--show-current"), head } };
}

function memory(f: Fixture, task: string, cwd?: string) {
  return f.invoke(candidateCli, parentSession, ["ledger", "memory", task], cwd);
}

function hook(f: Fixture, source: string, fields: Record<string, string> = { session_id: parentSession }) {
  const result = Bun.spawnSync([process.execPath, candidateCli, "ledger-hook"], {
    cwd: f.s.work,
    env: f.s.env,
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "SessionStart", source, cwd: f.s.work, ...fields })),
  });
  expect(result.exitCode).toBe(0);
  const output = result.stdout.toString();
  return output ? (JSON.parse(output).hookSpecificOutput.additionalContext as string) : "";
}

function expectSafe(text: string) {
  expect(text.includes(fixtureSecret)).toBe(false);
}

function expectRelay(text: string, label: string, head: string) {
  const { summary, next, risk, completed, remaining } = items(label);
  for (const term of [summary, next, ...risk, ...completed, ...remaining, head]) {
    expect(text.includes(term)).toBe(true);
  }
  expectSafe(text);
}

test(
  "R1 and R2 record task checkout snapshots and recover only the latest relay",
  () =>
    withParentFixture((f) => {
      f.open(parentSession, id);
      const app = mount(f, "app");
      const other = mount(f, "other");
      const checkouts = [app.snapshot, other.snapshot];
      const original = f.status(id);
      const receipt = f.ledger(
        parentSession,
        "relay",
        id,
        ...relayArgs("first", items("first").summary + " " + fixtureSecret),
      );
      const after = f.status(id);
      expect(after.events.slice(0, original.events.length)).toEqual(original.events);
      expect(after.events).toHaveLength(original.events.length + 1);
      const [event] = relayEvents(f);
      const payload = JSON.parse(event.payload_json);
      expectSafe(JSON.stringify([event, receipt, relayCard(f)]));
      expect(payload).toMatchObject({
        ...items("first"),
        summary: expect.stringContaining(items("first").summary),
        freeze_seq: null,
        repos: checkouts,
      });
      const path = isAbsolute(receipt.relay_path)
        ? relative(f.s.work, receipt.relay_path)
        : receipt.relay_path;
      expect(receipt).toMatchObject({ task_id: id, seq: event.seq, repos: checkouts });
      expect(path).toBe(`.workbench/runs/${id}/relay.md`);
      expect(receipt.guidance).toMatch(/safely close.*old main session.*new main session.*\$ready/i);
      expectRelay(relayCard(f), "first", app.snapshot.head);

      app.git("commit", "--allow-empty", "-m", "Advance the live checkout");
      const liveHead = app.git("rev-parse", "HEAD");
      const firstJson = f.ledger(parentSession, "memory", id, "--json");
      expect(firstJson.relay).toMatchObject({ seq: event.seq, repos: checkouts, stale: true });
      expect(firstJson.repos).toContainEqual(
        expect.objectContaining({ repo: "app", head_sha: app.snapshot.head, live_head_sha: liveHead }),
      );
      const rendered = memory(f, id, app.cwd);
      expect(rendered.code).toBe(0);
      expectRelay(JSON.stringify(firstJson), "first", app.snapshot.head);
      for (const view of [rendered.out, hook(f, "startup"), hook(f, "compact")]) {
        expect(view).toContain("[STALE]");
        for (const field of Object.values(items("first")).flat()) expect(view).not.toContain(field);
        expect(view).toContain(liveHead.slice(0, 8));
        expect(view).toMatch(/live HEAD/i);
      }

      f.ledger(
        parentSession,
        "attach",
        id,
        "--repo",
        "app",
        "--branch",
        branch,
        "--base",
        f.status(id).repos.find((repo: { repo: string }) => repo.repo === "app").base_sha,
        "--head",
        liveHead,
        "--worktree",
        app.cwd,
      );
      const freeze = f.freeze(parentSession, id);
      const latest = f.ledger(parentSession, "relay", id, ...relayArgs("second"));
      expect(latest.seq).toBeGreaterThan(receipt.seq);
      const events = relayEvents(f);
      expect(events).toHaveLength(2);
      expect(events[0]).toEqual(event);
      expect(JSON.parse(events[1].payload_json)).toMatchObject({
        ...items("second"),
        freeze_seq: freeze,
        repos: [{ ...app.snapshot, head: liveHead }, other.snapshot],
      });
      expect(latest.repos).toEqual(JSON.parse(events[1].payload_json).repos);

      const newMemory = f.ledger(parentSession, "memory", id, "--json");
      expect(newMemory.relay).toMatchObject({
        seq: latest.seq,
        freeze_seq: freeze,
        stale: false,
        stale_reasons: [],
      });
      for (const view of [
        JSON.stringify(newMemory),
        memory(f, id).out,
        relayCard(f),
        hook(f, "startup"),
        hook(f, "compact"),
      ]) {
        expectRelay(view, "second", liveHead);
        expect(view).not.toContain(items("first").summary);
      }
      const unfocused = hook(f, "compact", { session_id: "no-match" });
      expect(unfocused).toContain(`- ${id} (OPEN)`);
      expectRelay(unfocused, "second", liveHead);
      expect(unfocused).not.toContain("# Task " + id);
      const checkout = hook(f, "compact", { cwd: app.cwd, session_id: "no-match" });
      expect(checkout).toContain(items("second").summary);
      const both = hook(f, "compact", { cwd: app.cwd, session_id: parentSession });
      expect(both.split(items("second").summary)).toHaveLength(2);
      f.open("older-session", "older-work");
      expect(f.ledger(parentSession, "memory", "older-work", "--json").relay).toBeUndefined();
      expect(hook(f, "compact", { session_id: "older-session" })).toContain("# Task older-work");
      const ready = readFileSync(join(kit, "core/.agents/skills/ready/SKILL.md"), "utf8");
      expect(ready).toMatch(/relay|接力/i);
      expect(ready).toMatch(/OPEN/);
      expect(ready).toMatch(/选择范围|selection/i);
      expect(ready).toMatch(/SHA/);
      expect(ready).toMatch(/实时 HEAD|live HEAD/i);
    }),
  60_000,
);

function expectRejected(result: ReturnType<Fixture["call"]>, diagnostic: RegExp) {
  expect(result.code).not.toBe(0);
  expect(result.err).toMatch(diagnostic);
  expect(result.out + result.err).not.toMatch(/safely close|关闭旧主会话/i);
}

test(
  "R3 relay rejects invalid input, checkout and persistence failures and supports retry",
  () =>
    withParentFixture((f) => {
      f.open(parentSession, id);
      const app = mount(f, "app");
      f.ledger(parentSession, "relay", id, ...relayArgs("valid"));
      const original = f.status(id).events;
      const card = relayCard(f);
      function unchanged() {
        expect(f.status(id).events).toEqual(original);
        expect(relayCard(f)).toBe(card);
      }
      for (const [args, diagnostic] of [
        [["--next", "step"], /--summary/],
        [["--summary", "  \t", "--next", "step"], /--summary/],
        [["--summary", "summary"], /--next/],
        [["--summary", "summary", "--next", " \t "], /--next/],
      ] as const) {
        expectRejected(f.call(parentSession, "relay", id, ...args), diagnostic);
        unchanged();
      }
      expectRejected(f.call(parentSession, "relay", "missing-task", ...relayArgs("attempt")), /task|任务/i);
      unchanged();

      const gitLink = join(app.cwd, ".git");
      renameSync(gitLink, gitLink + "-saved");
      try {
        expectRejected(
          f.call(parentSession, "relay", id, ...relayArgs("broken")),
          /checkout|HEAD|worktree|git/i,
        );
      } finally {
        renameSync(gitLink + "-saved", gitLink);
      }
      unchanged();

      const cardPath = join(f.s.work, `.workbench/runs/${id}/relay.md`);
      renameSync(cardPath, cardPath + "-saved");
      mkdirSync(cardPath);
      try {
        expectRejected(
          f.call(parentSession, "relay", id, ...relayArgs("blocked-card")),
          /relay|directory|EISDIR/i,
        );
      } finally {
        rmSync(cardPath, { recursive: true });
        renameSync(cardPath + "-saved", cardPath);
      }
      unchanged();

      const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      try {
        db.run(`CREATE TRIGGER reject_fixture_relay BEFORE INSERT ON events
        WHEN NEW.event_type = 'SESSION_RELAY_RECORDED' BEGIN
          SELECT RAISE(ABORT, 'fixture relay insert rejected');
        END`);
        expectRejected(f.call(parentSession, "relay", id, ...relayArgs("blocked-event")), /relay|insert/i);
      } finally {
        db.run("DROP TRIGGER reject_fixture_relay");
        db.close();
      }
      unchanged();

      app.git("commit", "--allow-empty", "-m", "Retry checkout candidate");
      const recovered = f.ledger(parentSession, "relay", id, ...relayArgs("retry"));
      const latest = relayEvents(f).at(-1);
      const liveHead = app.git("rev-parse", "HEAD");
      expect(recovered.seq).toBe(latest.seq);
      expect(JSON.parse(latest.payload_json)).toMatchObject({
        summary: items("retry").summary,
        repos: [{ ...app.snapshot, head: liveHead }],
      });
      expectRelay(relayCard(f), "retry", liveHead);
    }),
  60_000,
);

test(
  "R4 handoff, close and cancel hide relays even with a preserved card",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app");
      const releaseBranch = "feat/relay-handoff";
      app.git("switch", "-c", releaseBranch);
      const head = app.commit(releaseBranch, "handoff-candidate");
      const handoff = "relay-handoff";
      f.open(parentSession, handoff, "pr");
      f.ledger(
        parentSession,
        "attach",
        handoff,
        "--repo",
        app.name,
        "--branch",
        releaseBranch,
        "--base",
        app.base,
        "--head",
        head,
      );
      f.completeEvidence(parentSession, handoff, app, releaseBranch);
      configureReceipts(f.s);
      recordReceipt(f, handoff, { repo: app.name, branch: releaseBranch, head }, "fat", "Fixture approval");
      syncFixturePr(f, handoff, app.name, releaseBranch, head);
      f.open(parentSession, "relay-close", "investigation");
      f.open(parentSession, "relay-cancel");
      for (const [task, status, args] of [
        [handoff, "HANDED_OFF", ["handoff", handoff]],
        ["relay-close", "CLOSED", ["close", "relay-close", "--no-archive"]],
        ["relay-cancel", "CANCELLED", ["cancel", "relay-cancel", "--reason", "Fixture complete"]],
      ] as const) {
        const checkOwnerPermission = () =>
          f.call(
            parentSession,
            "open",
            "same-thread-child",
            "--parent",
            task,
            "--title",
            "Rejected same-thread child",
            "--endpoint",
            "local",
            "--depth",
            "targeted",
          );
        const permissionBefore = checkOwnerPermission();
        expect(permissionBefore.code).not.toBe(0);
        expect(permissionBefore.err).toMatch(/session|会话/i);
        const before = f.status(task);
        const queueBefore = f.call(parentSession, "release", "status");
        expect(queueBefore.code).toBe(0);
        f.ledger(parentSession, "relay", task, ...relayArgs(task));
        const relayed = f.status(task);
        const { events, task: taskAfter, ...projection } = relayed;
        const { events: originalEvents, task: taskBefore, ...originalProjection } = before;
        const invariantTask = ({ tip_hash, updated_at, ...state }: Record<string, unknown>) => state;
        expect(invariantTask(taskAfter)).toEqual(invariantTask(taskBefore));
        expect(projection).toEqual(originalProjection);
        expect(events.slice(0, originalEvents.length)).toEqual(originalEvents);
        expect(f.call(parentSession, "release", "status").out).toBe(queueBefore.out);
        expect(checkOwnerPermission()).toEqual(permissionBefore);
        const card = relayCard(f, task);
        expect(card).toContain(items(task).summary);
        f.ledger(parentSession, ...args);
        const inactive = f.status(task);
        expect(inactive.task.status).toBe(status);
        f.s.privateFile(`.workbench/runs/${task}/relay.md`, card);
        expectRejected(f.call(parentSession, "relay", task, ...relayArgs("attempt")), /OPEN/i);
        expect(f.status(task).events).toEqual(inactive.events);
        expect(relayCard(f, task)).toBe(card);
        const json = f.ledger(parentSession, "memory", task, "--json");
        expect(json.relay).toBeUndefined();
        for (const view of [
          JSON.stringify(json),
          memory(f, task).out,
          hook(f, "startup"),
          hook(f, "compact"),
        ]) {
          expect(view).not.toContain(items(task).summary);
        }
        if (status === "HANDED_OFF") {
          expect(hook(f, "startup", {})).toContain(`- ${task} (HANDED_OFF)`);
          expect(hook(f, "startup", {})).toContain("Handoffs awaiting release: 1");
        }
      }
    }),
  60_000,
);
