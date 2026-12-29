import { expect, test } from "bun:test";
import { join } from "node:path";
import type { EventRecord } from "../../src/ledger/base/types";
import { reviewSession } from "../helpers/review-session";
import { parentSession, type parentFixture, withParentFixture } from "./parent-fixture";

type Fixture = ReturnType<typeof parentFixture>;
type Repo = ReturnType<Fixture["repo"]>;
type Target = { repo: Repo; branch: string; head: string };
const reason = "Operator approved another repair round";

function target(repo: Repo, branch: string): Target {
  repo.git("switch", "-c", branch);
  return { repo, branch, head: repo.commit(branch, branch) };
}

function attach(f: Fixture, task: string, { repo, branch, head }: Target) {
  f.ledger(
    parentSession,
    "attach",
    task,
    "--repo",
    repo.name,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
    "--worktree",
    repo.dir,
  );
}

function review(
  f: Fixture,
  task: string,
  { repo, branch, head }: Target,
  role = "quality",
  risk: "L1" | "L2" | "L3" | "pass" = "L1",
) {
  const report = f.s.privateFile(`.workbench/runs/${task}/${role}.md`, "Review findings.\n");
  return f.ledger(
    parentSession,
    "review-record",
    task,
    "--repo",
    repo.name,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
    "--role",
    role,
    "--status",
    risk === "pass" ? "pass" : "blocked",
    "--report",
    report,
    "--summary",
    "Review findings",
    "--session-id",
    reviewSession("fixture-reviewer"),
    ...(risk === "pass" ? [] : ["--risk", risk]),
  );
}

function events(f: Fixture, task: string): EventRecord[] {
  return f.status(task).events;
}

function resumed(f: Fixture, task: string) {
  return events(f, task).filter((e) => e.event_type === "REVIEW_BREAKER_RESUMED");
}

function refuse(f: Fixture, task: string, message: RegExp, ...args: string[]) {
  const before = events(f, task);
  const result = f.call(parentSession, "review-resume", task, ...args, "--json");
  expect(result.code, result.out + result.err).not.toBe(0);
  expect(result.out + result.err).toMatch(message);
  expect(events(f, task)).toEqual(before);
}

function resume(f: Fixture, task: string, ...args: string[]) {
  return f.ledger(parentSession, "review-resume", task, "--reason", reason, ...args, "--json");
}

const noTrigger = (receipt: { circuit_breaker?: { triggered?: boolean } }) =>
  expect(receipt.circuit_breaker?.triggered).not.toBe(true);

const stalled = (receipt: unknown) =>
  expect(receipt).toMatchObject({
    circuit_breaker: { triggered: true, consecutive_blocked: 3, reason: "convergence_stalled" },
  });

test("review-resume rejects invalid or empty cycles atomically and resolves a single attached group", async () => {
  await withParentFixture((f) => {
    const task = "resume-refusals";
    f.open(parentSession, task);
    refuse(f, task, /attach|repo|branch|target/i, "--reason", reason);
    const t = target(f.repo("app"), "candidate");
    attach(f, task, t);
    f.freeze(parentSession, task);
    refuse(f, task, /blocked|fail|breaker|resume/i, "--reason", reason);
    noTrigger(review(f, task, t));
    refuse(f, task, /reason/i, "--reason", "  ");
    refuse(f, task, /attach|repo|branch|target/i, "--reason", reason, "--repo", "other");
    refuse(f, task, /attach|repo|branch|target/i, "--reason", reason, "--branch", "missing");
    refuse(f, task, /blocked|fail|breaker|resume/i, "--reason", reason, "--role", "business");
    resume(f, task);
    const receipts = resumed(f, task);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]).toMatchObject({ repo: t.repo.name, branch: t.branch });
    expect(JSON.parse(receipts[0].payload_json)).toMatchObject({ reason, previous_consecutive_blocked: 1 });
    refuse(f, task, /blocked|fail|breaker|resume/i, "--reason", reason);
    noTrigger(review(f, task, t));
    review(f, task, t, "quality", "pass");
    refuse(f, task, /blocked|fail|breaker|resume/i, "--reason", reason);
    noTrigger(review(f, task, t));
    f.ledger(parentSession, "cancel", task, "--reason", "Fixture complete");
    refuse(f, task, /open|cancelled/i, "--reason", reason);
  });
}, 60_000);

test("role-scoped restore preserves the other role's L3 and convergence contribution, then group restore clears both", async () => {
  await withParentFixture((f) => {
    const task = "resume-groups";
    const otherTask = "independent-task";
    const repo = f.repo("app");
    const t = target(repo, "primary");
    const branch = "parallel";
    const dir = join(f.s.root, branch);
    repo.git("worktree", "add", "-b", branch, dir, t.head);
    const parallel = { repo: { ...repo, dir }, branch, head: t.head };
    const sibling = target(f.repo("other"), "primary");
    // A prior task owns the exact same repo and branch, so task identity alone isolates its counts.
    f.open(parentSession, otherTask);
    attach(f, otherTask, t);
    f.freeze(parentSession, otherTask);
    noTrigger(review(f, otherTask, t));
    noTrigger(review(f, otherTask, t));
    f.ledger(parentSession, "detach", otherTask, "--repo", repo.name, "--branch", t.branch);
    f.open(parentSession, task);
    for (const attached of [t, parallel, sibling]) attach(f, task, attached);
    f.freeze(parentSession, task);

    for (const [id, group] of [
      [task, parallel],
      [task, sibling],
    ] as const) {
      noTrigger(review(f, id, group));
      noTrigger(review(f, id, group));
    }
    noTrigger(review(f, task, t, "quality", "L1"));
    noTrigger(review(f, task, t, "business", "L2"));
    const third = review(f, task, t, "quality", "L3");
    expect(third.circuit_breaker).toMatchObject({
      triggered: true,
      consecutive_blocked: 3,
      latest_risk: "L3",
    });
    expect(third.circuit_breaker.reason).not.toBe("convergence_stalled");
    refuse(f, task, /attach|repo|branch|target|select/i, "--reason", reason);
    refuse(f, task, /attach|repo|branch|target|select/i, "--reason", reason, "--repo", t.repo.name);
    refuse(f, task, /attach|repo|branch|target|select/i, "--reason", reason, "--branch", t.branch);

    const group = ["--repo", t.repo.name, "--branch", t.branch];
    const before = events(f, task);
    const otherBefore = events(f, otherTask);
    resume(f, task, ...group, "--role", "quality");
    const after = events(f, task);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after).toHaveLength(before.length + 1);
    expect(events(f, otherTask)).toEqual(otherBefore);
    const next = review(f, task, t, "quality", "L3");
    expect(next.circuit_breaker).toMatchObject({
      triggered: true,
      consecutive_blocked: 2,
      latest_risk: "L3",
    });
    expect(next.circuit_breaker.reason).not.toBe("convergence_stalled");
    noTrigger(review(f, task, t, "business", "L1"));
    stalled(review(f, task, t, "business", "L1"));
    resume(f, task, ...group);
    expect(resumed(f, task)).toHaveLength(2);
    const freshA = review(f, task, t, "quality", "L3");
    noTrigger(freshA);
    noTrigger(review(f, task, t, "business", "L1"));
    noTrigger(review(f, task, t, "business", "L1"));
    stalled(review(f, task, t, "business", "L1"));
    noTrigger(review(f, task, t, "quality", "L1"));
    stalled(review(f, task, t, "quality", "L1"));

    for (const [id, independent] of [
      [task, parallel],
      [task, sibling],
    ] as const)
      stalled(review(f, id, independent));

    const readiness = f.call(parentSession, "readiness", task, "--json");
    expect(readiness.code).not.toBe(0);
    expect(JSON.parse(readiness.out)).toMatchObject({ ready: false });
    expect(f.ledger(parentSession, "waiver", "list", "--task", task)).toEqual([]);
    const rows = f.ledger(parentSession, "reviews", task);
    expect(rows.length).toBeGreaterThan(10);
    expect(rows.every((row: { status: string }) => row.status === "blocked")).toBe(true);
    expect(events(f, otherTask)).toEqual(otherBefore);
    f.ledger(parentSession, "detach", task, ...group);
    attach(f, otherTask, t);
    stalled(review(f, otherTask, t));
  });
}, 60_000);
