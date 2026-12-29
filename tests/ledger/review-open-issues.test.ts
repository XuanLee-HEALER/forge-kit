import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { reviewSession } from "../helpers/review-session";
import { parentSession, type parentFixture, withParentFixture } from "./parent-fixture";

type Fixture = ReturnType<typeof parentFixture>;
type Repo = ReturnType<Fixture["repo"]>;
type Target = { repo: Repo; branch: string; head: string };
type ReviewOptions = { role?: string; risk?: string; status?: "blocked" | "pass" | "incomplete" };
const timeout = 60_000;
const assumptions = "\n\n## Assumptions & Missing Inputs\n- NONE\n";

function target(repo: Repo, branch = "candidate"): Target {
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

function open(f: Fixture, task: string, ...targets: Target[]) {
  f.open(parentSession, task);
  for (const t of targets) attach(f, task, t);
  f.freeze(parentSession, task);
}

function reviewArgs(
  f: Fixture,
  task: string,
  { repo, branch, head }: Target,
  issues?: string,
  { role = "quality", risk = "L1", status = "blocked" }: ReviewOptions = {},
) {
  const report = f.s.privateFile(`.workbench/runs/${task}/${role}.md`, "Reviewed the candidate contract.\n");
  return [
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
    status,
    "--report",
    report,
    "--summary",
    "Review findings",
    "--session-id",
    reviewSession("fixture-reviewer"),
    ...(status === "blocked" ? ["--risk", risk] : []),
    ...(issues === undefined ? [] : ["--open-issues", issues]),
  ];
}

function review(f: Fixture, task: string, t: Target, issues?: string, options?: ReviewOptions) {
  return f.ledger(parentSession, ...reviewArgs(f, task, t, issues, options));
}

function events(f: Fixture, task: string): EventRecord[] {
  return f.status(task).events;
}

function meta(f: Fixture, task: string, seq: number) {
  const event = events(f, task).find((event) => event.seq === seq)!;
  return JSON.parse(event.payload_json).meta;
}

function noTrigger(receipt: { circuit_breaker?: { triggered?: boolean } }) {
  expect(receipt.circuit_breaker?.triggered).not.toBe(true);
}

function stalled(receipt: { circuit_breaker?: { stalled_issues?: string[] } }, ...issues: string[]) {
  expect(receipt.circuit_breaker).toMatchObject({ triggered: true, reason: "convergence_stalled" });
  expect(receipt.circuit_breaker?.stalled_issues?.slice().sort()).toEqual(issues.slice().sort());
}

function readiness(f: Fixture, task: string) {
  const result = f.call(parentSession, "readiness", task, "--json");
  expect(result.code).not.toBe(0);
  return JSON.parse(result.out);
}

test(
  "T03 stores normalized stable IDs and removes closed issues on the next native receipt",
  async () => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const task = "normalized";
      open(f, task, t);
      const help = f.call(parentSession, "review-record", "--help");
      expect(help.code).toBe(0);
      expect(help.out).toMatch(/--open-issues/);
      expect(help.out).toMatch(/(all open issue IDs|all unresolved stable IDs)/i);
      expect(help.out).toMatch(/(legacy|three)/i);
      const first = review(f, task, t, " Q-1 ,Q-2,Q-1,q-1 ");
      noTrigger(first);
      expect(meta(f, task, first.seq).open_issues).toEqual(["Q-1", "Q-2", "q-1"]);
      const second = review(f, task, t, "Q-2");
      expect(meta(f, task, second.seq).open_issues).toEqual(["Q-2"]);
      stalled(second, "Q-2");
    });
  },
  timeout,
);

test(
  "T04 rejects invalid ID fields atomically and preserves the valid-round window",
  async () => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const task = "invalid-ids";
      open(f, task, t);
      noTrigger(review(f, task, t, "Q-1"));
      const history = events(f, task);
      const before = readiness(f, task);
      for (const issues of ["", "  ", ",Q-1", "Q-1,", "Q-1,,Q-2", "Q-1, ,Q-2", "Q 1", "Q\t1", "Q\u00071"]) {
        const result = f.call(parentSession, ...reviewArgs(f, task, t, issues));
        expect(result.code, JSON.stringify(issues)).not.toBe(0);
        expect(result.err).toMatch(/--open-issues/);
        expect(events(f, task)).toEqual(history);
        expect(readiness(f, task)).toEqual(before);
      }
      noTrigger(review(f, task, t, "Q-2"));
      stalled(review(f, task, t, "Q-2"), "Q-2");
    });
  },
  timeout,
);

test.each([
  { rounds: ["Q-1", "Q-2", "Q-2,Q-3"], common: ["Q-2"] },
  { rounds: ["Q-1,Q-2", "Q-2,Q-1,Q-3"], common: ["Q-1", "Q-2"] },
  { rounds: ["Q-1", "Q-2", "Q-1", "Q-3"], common: [] },
])(
  "T05–06 compares only adjacent complete lists: $rounds",
  async ({ rounds, common }) => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const task = "adjacent";
      open(f, task, t);
      for (const [index, issues] of rounds.entries()) {
        const result = review(f, task, t, issues);
        if (common.length && index === rounds.length - 1) stalled(result, ...common);
        else noTrigger(result);
      }
    });
  },
  timeout,
);

test(
  "T06 isolates task, repo, branch and role while normalizing equivalent repo selectors",
  async () => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const dir = join(f.s.root, "parallel");
      t.repo.git("worktree", "add", "-b", "parallel", dir, t.head);
      const parallel = { repo: { ...t.repo, dir }, branch: "parallel", head: t.head };
      const sibling = target(f.repo("other"));
      open(f, "prior-task", t);
      noTrigger(review(f, "prior-task", t, "Q-1"));
      f.ledger(parentSession, "detach", "prior-task", "--repo", t.repo.name, "--branch", t.branch);
      const task = "isolated";
      open(f, task, t, parallel, sibling);
      noTrigger(review(f, task, t, "Q-1"));
      noTrigger(review(f, task, parallel, "Q-1"));
      noTrigger(review(f, task, sibling, "Q-1"));
      noTrigger(review(f, task, t, "Q-1", { role: "business" }));
      const alias = { ...t, repo: { ...t.repo, name: "./app/" } };
      const second = review(f, task, alias, "Q-1");
      expect(second.repo).toBe(t.repo.name);
      stalled(second, "Q-1");
    });
  },
  timeout,
);

test.each([
  { rounds: [undefined, undefined, undefined], oldCount: true },
  { rounds: ["Q-1", "Q-2", undefined], oldCount: true },
  { rounds: ["Q-1", undefined, "Q-1"], oldCount: false },
  { rounds: [undefined, "Q-1"], oldCount: false },
])(
  "T07 retains the omitted-ID compatibility rules: $rounds",
  async ({ rounds, oldCount }) => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const task = "legacy";
      open(f, task, t);
      for (const [index, issues] of rounds.entries()) {
        const receipt = review(f, task, t, issues);
        if (issues === undefined) expect(meta(f, task, receipt.seq)).not.toHaveProperty("open_issues");
        if (oldCount && index === rounds.length - 1) {
          expect(receipt.circuit_breaker).toMatchObject({
            triggered: true,
            reason: "convergence_stalled",
            consecutive_blocked: 3,
          });
          expect(receipt.circuit_breaker).not.toHaveProperty("stalled_issues");
        } else noTrigger(receipt);
      }
    });
  },
  timeout,
);

test.each([
  "pass",
  "requirement",
  "invariant",
  "confirmation",
  "commit",
  "tech_spec",
  "test_spec",
  "refreeze",
  "incomplete",
])(
  "T08 observes the convergence boundary for %s",
  async (boundary) => {
    await withParentFixture((f) => {
      const task = "window";
      const t = target(f.repo("app"));
      open(f, task, t);
      const first = review(f, task, t, "Q-1");
      noTrigger(first);
      switch (boundary) {
        case "pass":
          review(f, task, t, undefined, { status: "pass" });
          break;
        case "incomplete":
          review(f, task, t, undefined, { status: "incomplete" });
          break;
        case "commit":
          t.head = t.repo.commit(t.branch, "Next candidate");
          break;
        case "confirmation": {
          // The historical fixture from review-batches isolates confirmation from amendments.
          const dir = `.workbench/specs/${task}-archive`;
          const scope = "Historical fixture scope." + assumptions;
          const docPath = dir + "/ssot.md";
          f.s.privateFile(docPath, scope);
          using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
          const confirmation = withImmediateTx(db, () =>
            appendEventInTx(db, {
              task_id: task,
              actor: "human",
              session_id: parentSession,
              event_type: "SPEC_CONFIRMED",
              payload: {
                spec_dir: dir,
                doc_key: "ssot",
                doc_path: docPath,
                doc_sha256: createHash("sha256").update(scope).digest("hex"),
              },
            }),
          );
          expect(confirmation.seq).toBeGreaterThan(first.seq);
          const spec = f.ledger(parentSession, "freeze", task, "--lock-tests", "contract.ts").spec;
          expect(spec).toMatchObject({ state: "FROZEN", ssot_confirmed_seq: confirmation.seq });
          expect(spec.freeze_seq).toBeGreaterThan(confirmation.seq);
          break;
        }
        case "refreeze":
          f.ledger(parentSession, "freeze", task, "--lock-tests", "contract.ts", "--lock-tests", "*.test.ts");
          break;
        default:
          f.ledger(parentSession, "amend", task, "--scope", boundary, "--reason", "Revise the fixture");
          f.freeze(parentSession, task);
      }
      const receipt = review(f, task, t, "Q-1");
      if (["pass", "requirement", "invariant", "confirmation"].includes(boundary)) noTrigger(receipt);
      else stalled(receipt, "Q-1");
    });
  },
  timeout,
);

test(
  "T08–09 role-scoped resume resets only its matching ID window and retains blocked readiness",
  async () => {
    await withParentFixture((f) => {
      const task = "resume";
      const t = target(f.repo("app"));
      open(f, task, t);
      noTrigger(review(f, task, t, "Q-1"));
      noTrigger(review(f, task, t, "Q-1", { role: "business" }));
      stalled(review(f, task, t, "Q-1"), "Q-1");
      const history = events(f, task);
      const priorReadiness = readiness(f, task);
      const invalid = f.call(parentSession, "review-resume", task, "--reason", "  ", "--role", "quality");
      expect(invalid.code).not.toBe(0);
      expect(events(f, task)).toEqual(history);
      f.ledger(
        parentSession,
        "review-resume",
        task,
        "--role",
        "quality",
        "--reason",
        "Operator approved the fixture round",
        "--json",
      );
      const blocker = readiness(f, task);
      expect(blocker.ready).toBe(false);
      expect(blocker.missing).toEqual(priorReadiness.missing);
      expect(blocker.missing.join("\n")).toMatch(/business/i);
      expect(blocker.missing.join("\n")).toMatch(/quality/i);
      noTrigger(review(f, task, t, "Q-1"));
      stalled(review(f, task, t, "Q-1", { role: "business" }), "Q-1");
    });
  },
  timeout,
);

test.each([false, true])(
  "T09 retains independent L3 protection (dual hit: %s)",
  async (dual) => {
    await withParentFixture((f) => {
      const task = "l3-fixture";
      const t = target(f.repo("app"));
      open(f, task, t);
      noTrigger(review(f, task, t, "Q-1"));
      const second = review(f, task, t, dual ? "Q-1" : "Q-2", { risk: "L3" });
      expect(second.circuit_breaker).toMatchObject({
        triggered: true,
        consecutive_blocked: 2,
        latest_risk: "L3",
      });
      if (dual) {
        stalled(second, "Q-1");
        expect(second.circuit_breaker.l3).toMatchObject({ triggered: true, consecutive_blocked: 2 });
      } else expect(second.circuit_breaker.reason).not.toBe("convergence_stalled");
    });
  },
  timeout,
);

test(
  "T07 historical native receipt without IDs or risk does not stall the next ID-aware round",
  async () => {
    await withParentFixture((f) => {
      const t = target(f.repo("app"));
      const task = "historical";
      open(f, task, t);
      const first = review(f, task, t);
      noTrigger(first);
      const original = events(f, task).find(({ seq }) => seq === first.seq)!;
      const payload = JSON.parse(original.payload_json);
      delete payload.meta.risk;
      // Model the pre-risk native writer using the fixture's actual freeze-bound receipt.
      using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
      const historical = withImmediateTx(db, () => appendEventInTx(db, { ...original, payload }));
      expect(historical.seq).toBeGreaterThan(original.seq);
      noTrigger(review(f, task, t, "Q-1"));
    });
  },
  timeout,
);
