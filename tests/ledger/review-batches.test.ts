import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/store";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { task } from "../../src/ui/projections/task-projections";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import {
  configure,
  createWaiver,
  listWaivers,
  readiness,
  ready,
  record,
  type Fixture,
  type Repo,
  type Task,
  verify,
  verifyAfterRefreeze,
} from "../helpers/evidence-fixture";
import { reviewSession } from "../helpers/review-session";

const timeout = 60_000;
const release = sandbox();
let candidate: string;

beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);

afterAll(() => {
  release.cleanup();
  expect(existsSync(release.root)).toBe(false);
});

const reportText = "# Findings\r\n\n核对指定版本和交付范围。\n";
const summary = "Reviewed the candidate behavior";
const reason = "Accept limited exposure while the rollout is supervised";
const revisit = "Revisit before increasing the rollout";
const guidance =
  "L3 circuit breaker triggered: stop auto-patching and escalate to the operator to decide whether to continue fixing or approve an rw- risk waiver.";

function change(repo: Repo, description: string) {
  writeFileSync(join(repo.dir, "product.txt"), description + "\n");
  repo.git("add", "--", "product.txt");
  repo.git("commit", "-m", description);
  return repo.head();
}

type Status = "blocked" | "pass" | "incomplete";
type ReviewTarget = Pick<Task, "id" | "repo">;
function reviewArgs(
  f: Fixture,
  t: ReviewTarget,
  status: Status,
  {
    repo = t.repo,
    base = repo.base,
    role = "quality",
    risk,
    note = summary,
    body = reportText,
  }: {
    repo?: Repo;
    base?: string;
    role?: string;
    risk?: string;
    note?: string;
    body?: string;
  } = {},
) {
  const report = f.s.privateFile(`.workbench/runs/${t.id}/risk-report.md`, body);
  return [
    "review-record",
    t.id,
    "--repo",
    repo.name,
    "--branch",
    repo.branch,
    "--base",
    base,
    "--head",
    repo.head(),
    "--status",
    status,
    "--role",
    role,
    "--report",
    report,
    "--summary",
    note,
    "--session-id",
    reviewSession("fixture-reviewer"),
    "--model",
    "fixture-model",
    "--effort",
    "medium",
    ...(risk === undefined ? [] : ["--risk", risk]),
  ];
}

type ReviewOptions = Parameters<typeof reviewArgs>[3];
function review(f: Fixture, t: ReviewTarget, status: Status, options?: ReviewOptions) {
  return f.ledger(...reviewArgs(f, t, status, options));
}

function circuit(receipt: { circuit_breaker?: { triggered?: boolean } }, count?: number) {
  if (count === undefined) {
    expect(receipt.circuit_breaker?.triggered).not.toBe(true);
    return;
  }
  expect(receipt.circuit_breaker).toMatchObject({
    triggered: true,
    consecutive_blocked: count,
    latest_risk: "L3",
    guidance,
  });
}

function reviews(f: Fixture, t: ReviewTarget) {
  return f.ledger("reviews", t.id);
}

function waiverArgs(t: Task, seq: number, extra = ["--reason", reason, "--revisit", revisit]) {
  return ["waiver", "create", "--task", t.id, "--repo", t.repo.name, "--review", String(seq), ...extra];
}

function waive(f: Fixture, t: Task, seq: number, disposition?: "wont_fix") {
  const row = f.ledger(...waiverArgs(t, seq), ...(disposition ? ["--disposition", disposition] : []));
  expect(row.waiver_id).toMatch(/^rw-\d{4}-[0-9a-f]{4}$/);
  expect(row.status).toBe("PENDING");
  return row.waiver_id as string;
}

function waiverEvents(t: Task, type: string) {
  return t
    .events()
    .filter((event) => event.event_type === type)
    .map((event) => ({
      ...event,
      payload: JSON.parse(event.payload_json),
    }));
}

function unchanged(f: Fixture, t: Task, args: string[], message: RegExp, checkReadiness = false) {
  const before = { status: t.status(), reviews: reviews(f, t), waivers: listWaivers(f, t) };
  const gate = checkReadiness ? readiness(f, t, t.repo) : undefined;
  refusal(f.call("ledger", ...args), message);
  expect({ status: t.status(), reviews: reviews(f, t), waivers: listWaivers(f, t) }).toEqual(before);
  if (gate) expect(readiness(f, t, t.repo)).toEqual(gate);
}

function setRoles(f: Fixture, roles: string[], depth = "targeted") {
  const path = ".workbench/workbench.yaml";
  const config = parse(f.s.read(path));
  config.extensions.review = { required_roles: { [depth]: roles } };
  f.s.privateFile(path, stringify(config));
}

function finding(seq: number) {
  return new RegExp(`#${seq}\\b`);
}

function diagnostics(f: Fixture, t: Task) {
  const view = readiness(f, t, t.repo);
  expect(view.ready, JSON.stringify(view)).toBe(false);
  expect(view.freeze_seq).toBe(t.status().spec.freeze_seq);
  return view.missing.join("\n");
}

test(
  "R1 blocked review normalizes risk and keeps the native receipt contract",
  () => {
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "review-risk");
      const { name: repo, branch, base, head } = t.repo;
      const { freeze_seq, evidence_floor_seq } = t.status().spec;
      const bytes = Buffer.from(reportText);
      const report_sha256 = createHash("sha256").update(bytes).digest("hex");
      for (const [risk, role] of [
        ["l1", "quality"],
        ["L2", "business"],
        ["l3", "comments"],
      ]) {
        const event = review(f, t, "blocked", { risk, role });
        const stored = t.evidence().at(-1)!;
        const receiptFields = {
          role,
          base,
          head: head(),
          report_sha256,
          risk: risk.toUpperCase(),
          model: "fixture-model",
          effort: "medium",
          session_id: reviewSession("fixture-reviewer"),
        };
        expect(event.seq).toBe(stored.seq);
        expect(stored).toMatchObject({
          task_id: t.id,
          repo,
          branch,
          sha: head(),
          receipt: {
            kind: "review",
            source: "subagent",
            status: "fail",
            summary,
            meta: {
              ...receiptFields,
              report_status: "blocked",
              freeze_seq,
              review_task_id: t.id,
              review_floor_seq: evidence_floor_seq.review,
            },
          },
        });
        const report_path = stored.receipt.meta.report_path;
        expect(readFileSync(resolve(f.s.work, report_path))).toEqual(bytes);
        expect(reviews(f, t).at(-1)).toMatchObject({
          ...receiptFields,
          seq: event.seq,
          repo,
          branch,
          kind: "review",
          source: "subagent",
          status: "blocked",
          summary,
          report_path,
        });
      }
      for (const [status, risk] of [
        ["blocked", undefined],
        ["blocked", "high"],
        ["pass", "L3"],
        ["incomplete", "L1"],
      ] as const) {
        unchanged(f, t, reviewArgs(f, t, status, { risk }), /risk/i, true);
      }
      for (const status of ["pass", "incomplete"] as const) {
        const receipt = review(f, t, status);
        const row = reviews(f, t).at(-1);
        expect(row).toMatchObject({ seq: receipt.seq, status });
        expect(row.risk ?? undefined).toBeUndefined();
        expect(t.evidence().at(-1)!.receipt.meta.risk).toBeUndefined();
      }
    });
  },
  timeout,
);

test(
  "R2 circuit breaker follows event order across HEAD changes and resets on pass",
  () => {
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "review-threshold");
      const headA = t.repo.head();
      circuit(review(f, t, "blocked", { risk: "L2" }));
      const headB = change(t.repo, "Review feedback update");
      expect(headB).not.toBe(headA);
      circuit(review(f, t, "blocked", { risk: "L3", role: "business" }), 2);
      expect(reviews(f, t)).toMatchObject([{ head: headA }, { head: headB }]);
      circuit(review(f, t, "blocked", { risk: "L2", role: "business" }));
      circuit(review(f, t, "incomplete", { role: "business" }));
      circuit(review(f, t, "blocked", { risk: "L3" }), 4);
      circuit(review(f, t, "pass", { role: "business" }));
      const afterOtherRolePass = review(f, t, "blocked", { risk: "L3" });
      stalled(afterOtherRolePass, 3, "L3");
      expect(afterOtherRolePass.circuit_breaker.l3).toBeUndefined();
      circuit(review(f, t, "blocked", { risk: "L3", role: "comments" }), 2);
    });
  },
  timeout,
);

test(
  "R3 foreign task, repo, branch and freeze events neither increment nor reset the circuit breaker",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const sibling = f.siblingClone(repo);
      const branch = f.checkout(repo, "parallel", repo.head());
      const other = f.open(repo, "other-task");
      review(f, other, "blocked", { risk: "L2" });
      f.ledger("cancel", other.id, "--reason", "The target task takes ownership of this branch");
      const t = f.open(repo, "review-isolation", "local", [sibling, branch]);
      const before = review(f, t, "blocked", { risk: "L2" });
      expect(t.amend()).toBeGreaterThan(before.seq);
      review(f, t, "blocked", { risk: "L2", repo: sibling });
      review(f, t, "blocked", { risk: "L2", repo: branch });
      circuit(review(f, t, "blocked", { risk: "L3" }));
      review(f, t, "pass", { repo: sibling });
      review(f, t, "pass", { repo: branch });
      circuit(review(f, t, "blocked", { risk: "L3" }), 2);
    });
  },
  timeout,
);

const fixtureAssumptions = "\n\n## Assumptions & Missing Inputs\n- NONE\n";

function confirmedTask(f: Fixture, repo: Repo, id: string) {
  f.ledger(
    "open",
    "--id",
    id,
    "--title",
    id,
    "--repo",
    repo.name,
    "--branch",
    repo.branch,
    "--worktree",
    repo.dir,
    "--base",
    repo.base,
    "--head",
    repo.head(),
    "--depth",
    "full",
    "--endpoint",
    "local",
    "--session-id",
    "fixture-main",
  );
  const dir = `.workbench/specs/${id}`;
  const put = (name: string, body: string) => f.s.privateFile(`${dir}/${name}.md`, body + "\n");
  put("ssot", "Preserve the fixture contract." + fixtureAssumptions);
  const earlier = f.ledger("spec-status", id);
  expect(earlier.freeze_seq).toBeNull();
  f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: `确认规格 ${id}` });
  put("test-spec", "Exercise the contract.");
  put("tech-spec", "Keep the existing entry point.");
  const freeze = (...locks: string[]) =>
    f.ledger("freeze", id, ...locks.flatMap((path) => ["--lock-tests", path])).spec;
  const first = freeze("contract.txt");
  expect(first.ssot_confirmed_seq).toBeGreaterThan(0);
  expect(first.freeze_seq).toBeGreaterThan(first.ssot_confirmed_seq);
  return { id, repo, put, freeze };
}

function noConvergence(receipt: { circuit_breaker?: { triggered?: boolean; reason?: string } }) {
  expect(receipt.circuit_breaker?.reason).not.toBe("convergence_stalled");
}

function stalled(receipt: { circuit_breaker?: { guidance?: string } }, rounds: number, risk: string) {
  expect(receipt.circuit_breaker).toMatchObject({
    triggered: true,
    reason: "convergence_stalled",
    consecutive_blocked: rounds,
    latest_risk: risk,
    guidance: expect.stringMatching(/stop auto-patching.*operator.*(upstream abstraction|scope boundary)/i),
  });
}

test(
  "V1 native review convergence survives test and technical refreezes without reviving review evidence",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      setRoles(f, ["quality", "business"], "full");
      const repo = f.initRepo("service");
      const t = confirmedTask(f, repo, "review-cross-freeze");
      const first = review(f, t, "blocked", { risk: "L1" });
      circuit(first);
      const oldHead = repo.head();

      f.ledger("amend", t.id, "--scope", "test_spec", "--reason", "Extend the fixture checks");
      t.put("test-spec", "Exercise the contract and the existing targeted check.");
      change(repo, "Adjust the first candidate");
      const locked = t.freeze("contract.txt", "targeted-pass.test.ts");
      expect(locked.locked_test_globs).toEqual(["contract.txt", "targeted-pass.test.ts"]);
      const second = review(f, t, "blocked", { risk: "L2" });
      circuit(second);
      expect(repo.head()).not.toBe(oldHead);
      expect(second.seq).toBeGreaterThan(locked.freeze_seq);
      const historical = review(f, t, "pass", { role: "business" });

      f.ledger(
        "amend",
        t.id,
        "--scope",
        "tech_spec",
        "--reason",
        "Revise the fixture implementation approach",
      );
      t.put("tech-spec", "Keep the existing entry point and simplify the implementation.");
      const current = t.freeze();
      const third = review(f, t, "blocked", { risk: "L1" });
      const fourth = review(f, t, "blocked", { risk: "L2" });
      expect(current.freeze_seq).toBeGreaterThan(second.seq);
      stalled(third, 3, "L1");
      stalled(fourth, 4, "L2");
      const history = reviews(f, t);
      expect(history.map((row: { seq: number; status: string }) => [row.seq, row.status])).toEqual([
        [first.seq, "blocked"],
        [second.seq, "blocked"],
        [historical.seq, "pass"],
        [third.seq, "blocked"],
        [fourth.seq, "blocked"],
      ]);
      const blocked = f.call("ledger", "readiness", t.id, "--json");
      expect(blocked.code).toBe(1);
      const view = JSON.parse(blocked.out);
      expect(view).toMatchObject({ ready: false, freeze_seq: current.freeze_seq });
      expect(view.missing.join("\n")).not.toMatch(/business/i);
      expect(view.missing.join("\n")).toMatch(/quality/i);
      expect(f.ledger("spec-status", t.id)).toEqual(current);
      expect(f.ledger("status", "--task", t.id, "--json").task.status).toBe("OPEN");
      expect(f.ledger("waiver", "list", "--task", t.id)).toEqual([]);
    });
  },
  timeout,
);

test(
  "V2 task, repo, branch and role are independent while CLI repo aliases share a review group",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const branch = f.checkout(repo, "parallel", repo.head());
      const sibling = f.siblingClone(repo);
      const other = f.open(repo, "prior-task");
      circuit(review(f, other, "blocked", { risk: "L1" }));
      circuit(review(f, other, "blocked", { risk: "L2" }));
      review(f, other, "pass");
      circuit(review(f, other, "blocked", { risk: "L1" }));
      const ending = review(f, other, "blocked", { risk: "L2" });
      circuit(ending);
      f.ledger("cancel", other.id, "--reason", "Release the fixture attachment");
      const t = f.open(repo, "review-group-isolation", "local", [sibling, branch]);
      const first = review(f, t, "blocked", { risk: "L1" });
      const second = review(f, t, "blocked", { risk: "L2", repo: { ...repo, name: "./service/" } });
      expect(second.repo).toBe(repo.name);
      circuit(first);
      circuit(second);
      for (const group of [{ repo: sibling }, { repo: branch }, { role: "business" }]) {
        review(f, t, "pass", group);
        circuit(review(f, t, "blocked", { ...group, risk: "L1" }));
        circuit(review(f, t, "blocked", { ...group, risk: "L2" }));
        stalled(review(f, t, "blocked", { ...group, risk: "L1" }), 3, "L1");
      }
      stalled(review(f, t, "blocked", { risk: "L2" }), 3, "L2");
      expect(reviews(f, other).at(-1)).toMatchObject({ seq: ending.seq, status: "blocked" });

      review(f, t, "pass");
      circuit(review(f, t, "blocked", { risk: "L2" }));
      circuit(review(f, t, "blocked", { risk: "L1" }));
      stalled(review(f, t, "blocked", { risk: "L2" }), 3, "L2");
    });
  },
  timeout,
);

test.each(["requirement", "invariant"])(
  "V2 a %s amendment starts a fresh convergence cycle after confirmation",
  (scope) => {
    withLifecycle(candidate, (f) => {
      const t = confirmedTask(f, f.initRepo("service"), "review-cycle-reset");
      circuit(review(f, t, "blocked", { risk: "L1" }));
      circuit(review(f, t, "blocked", { risk: "L2" }));
      const amendment = f.ledger(
        "amend",
        t.id,
        "--scope",
        scope,
        "--reason",
        "Change the approved fixture behavior",
      );
      t.put("ssot", "Preserve the revised fixture contract." + fixtureAssumptions);
      const hooks = f.s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: `确认规格 ${t.id}` });
      for (const hook of hooks) expect(hook.code, hook.text).toBe(0);
      const confirmed = f.ledger("spec-status", t.id).ssot_confirmed_seq;
      expect(confirmed).toBeGreaterThan(amendment.event.seq);
      expect(t.freeze().freeze_seq).toBeGreaterThan(confirmed);
      circuit(review(f, t, "blocked", { risk: "L2" }));
      circuit(review(f, t, "blocked", { risk: "L1" }));
      stalled(review(f, t, "blocked", { risk: "L2" }), 3, "L2");
    });
  },
  timeout,
);

test(
  "V2 historical receipts start at the latest confirmation or at the first native review",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const t = f.open(repo, "historical-review-cycle");
      const first = review(f, t, "blocked", { risk: "L1" });
      const second = review(f, t, "blocked", { risk: "L2" });
      circuit(first);
      circuit(second);
      const before = reviews(f, t);
      refusal(f.call("ledger", ...reviewArgs(f, t, "blocked", { risk: "invalid" })), /risk/i);
      expect(reviews(f, t)).toEqual(before);
      const native = t.evidence().find(({ seq }) => seq === second.seq)!;
      const ledger = new Ledger(f.s.work);
      try {
        ledger.recordEvidence({
          task_id: t.id,
          repo: repo.name,
          branch: repo.branch,
          sha: repo.head(),
          kind: "review",
          source: "tool",
          actor: "tool",
          status: "fail",
          summary,
          meta: native.receipt.meta,
        });
      } finally {
        ledger.closeDb();
      }

      const third = review(f, t, "blocked", { risk: "L2" });
      stalled(third, 3, "L2");
      review(f, t, "pass");
      circuit(review(f, t, "blocked", { risk: "L1" }));
      const lastBeforeConfirmation = review(f, t, "blocked", { risk: "L2" });
      circuit(lastBeforeConfirmation);

      // Only the disposable historical fixture puts a confirmation after valid frozen reviews.
      const dir = `.workbench/specs/${t.id}-archive`;
      const ssot = "Historical fixture scope." + fixtureAssumptions;
      const docPath = dir + "/ssot.md";
      f.s.privateFile(docPath, ssot);
      const confirmation = (() => {
        using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
        return withImmediateTx(db, () =>
          appendEventInTx(db, {
            task_id: t.id,
            actor: "human",
            session_id: "fixture-main",
            event_type: "SPEC_CONFIRMED",
            payload: {
              spec_dir: dir,
              doc_key: "ssot",
              doc_path: docPath,
              doc_sha256: createHash("sha256").update(ssot).digest("hex"),
            },
          }),
        );
      })();
      expect(confirmation.seq).toBeGreaterThan(lastBeforeConfirmation.seq);
      const current = f.ledger("freeze", t.id, "--lock-tests", "contract.txt").spec;
      expect(current).toMatchObject({ state: "FROZEN", ssot_confirmed_seq: confirmation.seq });
      expect(current.freeze_seq).toBeGreaterThan(confirmation.seq);
      circuit(review(f, t, "blocked", { risk: "L1" }));
      circuit(review(f, t, "blocked", { risk: "L2" }));
      stalled(review(f, t, "blocked", { risk: "L1" }), 3, "L1");
    });
  },
  timeout,
);

test(
  "V3 L3 still triggers on two current-freeze blocked reviews and remains visible on a dual hit",
  () => {
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "review-dual-stop");
      circuit(review(f, t, "blocked", { risk: "L1" }));
      const second = review(f, t, "blocked", { risk: "L3" });
      circuit(second, 2);
      noConvergence(second);
      const third = review(f, t, "blocked", { risk: "L3" });
      stalled(third, 3, "L3");
      expect(third.circuit_breaker.l3).toMatchObject({ triggered: true, consecutive_blocked: 3 });

      const next = f.open(f.checkout(t.repo, "l3-refreeze", t.repo.head()), "review-l3-refreeze");
      circuit(review(f, next, "blocked", { risk: "L1" }));
      f.ledger("freeze", next.id, "--lock-tests", "contract.txt", "--lock-tests", "targeted-pass.test.ts");
      circuit(review(f, next, "blocked", { risk: "L3" }));
    });
  },
  timeout,
);

test(
  "W1 one current native L3 permits a pending waiver bound to the report and exact review",
  () => {
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "risk-waiver");
      const reviewed = review(f, t, "blocked", { risk: "L3", role: "business" });
      circuit(reviewed);
      // Bun tests default to UTC, while the sandboxed CLI otherwise uses the host's local date.
      f.s.env.TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const before = new Date();
      const id = waive(f, t, reviewed.seq);
      const after = new Date();
      const date = (instant: Date) =>
        `${instant.getMonth() + 1}`.padStart(2, "0") + `${instant.getDate()}`.padStart(2, "0");
      expect([date(before), date(after)]).toContain(id.split("-")[1]);
      const report = join(f.s.work, ".workbench/runs", t.id, "risk-report.md");
      const report_sha256 = createHash("sha256").update(readFileSync(report)).digest("hex");
      expect(reviews(f, t)).toMatchObject([{ seq: reviewed.seq, report_sha256 }]);
      const binding = {
        repo: t.repo.name,
        branch: t.repo.branch,
        head: t.repo.head(),
        freeze_seq: t.status().spec.freeze_seq,
        review_seq: reviewed.seq,
        role: "business",
        report_sha256,
      };
      expect(listWaivers(f, t)).toMatchObject([
        {
          waiver_id: id,
          status: "PENDING",
          task_id: t.id,
          ...binding,
          reason,
          revisit,
        },
      ]);
      expect(waiverEvents(t, "RISK_WAIVER_CREATED")).toMatchObject([
        {
          task_id: t.id,
          repo: binding.repo,
          branch: binding.branch,
          sha: binding.head,
          payload: { ...binding, waiver_id: id, reason, revisit },
        },
      ]);
    });
  },
  timeout,
);

test(
  "W2 invalid waiver parameters or task state leave no write behind",
  () => {
    withLifecycle(candidate, (f) => {
      const t = f.open(f.initRepo("service"), "waiver-parameters");
      const reviewed = review(f, t, "blocked", { risk: "L3" });
      for (const [extra, message] of [
        [["--revisit", revisit], /reason/i],
        [["--reason", "   ", "--revisit", revisit], /reason/i],
        [["--reason", reason], /revisit/i],
        [["--reason", reason, "--revisit", "   "], /revisit/i],
        [["--reason", reason, "--revisit", revisit, "--stage", "baseline"], /stage|exclusive|exactly one/i],
        [
          ["--reason", reason, "--revisit", revisit, "--evidence", "staging"],
          /evidence|exclusive|exactly one/i,
        ],
      ] as const) {
        unchanged(f, t, waiverArgs(t, reviewed.seq, [...extra]), message);
        unchanged(f, t, waiverArgs(t, reviewed.seq, [...extra, "--disposition", "wont_fix"]), message);
      }

      const closed = f.open(f.initRepo("sibling"), "closed-waiver-task");
      const closedReview = review(f, closed, "blocked", { risk: "L3" });
      f.ledger("cancel", closed.id, "--reason", "Fixture task cancelled");
      unchanged(f, closed, waiverArgs(closed, closedReview.seq), /\bOPEN\b/i);

      const unfrozen = f.open(closed.repo, "unfrozen-waiver-task");
      const unfrozenReview = review(f, unfrozen, "blocked", { risk: "L3" });
      f.ledger("amend", unfrozen.id, "--scope", "requirement", "--reason", "Revise fixture specification");
      unchanged(f, unfrozen, waiverArgs(unfrozen, unfrozenReview.seq), /FROZEN|freeze|冻结/i);

      expect(waiverEvents(t, "RISK_WAIVER_CREATED")).toEqual([]);
      waive(f, t, reviewed.seq);
      expect(waiverEvents(t, "RISK_WAIVER_CREATED")).toHaveLength(1);
    });
  },
  timeout,
);

test(
  "W3 only native L3 review identity and the live attachment can qualify",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const sibling = f.siblingClone(repo);
      const branch = f.checkout(repo, "detached", repo.head());
      const other = f.open(repo, "other-waiver-task");
      const foreign = review(f, other, "blocked", { risk: "L3" });
      f.ledger("cancel", other.id, "--reason", "The target task takes ownership of this branch");
      const t = f.open(repo, "waiver-identity", "local", [sibling, branch]);
      const previous = review(f, t, "blocked", { risk: "L3" });
      t.amend();
      const detached = review(f, t, "blocked", { risk: "L3", repo: branch });
      t.detach(branch);
      const current = review(f, t, "blocked", { risk: "L3" });
      const native = t.evidence().find((event) => event.seq === current.seq)!;
      // Seed a historical tool receipt with the same metadata a native review would carry.
      const db = new Ledger(f.s.work);
      let forged: number;
      try {
        forged = db.recordEvidence({
          task_id: t.id,
          repo: repo.name,
          branch: repo.branch,
          sha: repo.head(),
          kind: "review",
          source: "tool",
          actor: "tool",
          status: "fail",
          summary,
          meta: native.receipt.meta,
        }).seq;
      } finally {
        db.closeDb();
      }
      const rejected = [
        review(f, t, "pass").seq,
        review(f, t, "incomplete").seq,
        review(f, t, "blocked", { risk: "L1" }).seq,
        review(f, t, "blocked", { risk: "L2" }).seq,
        foreign.seq,
        review(f, t, "blocked", { risk: "L3", repo: sibling }).seq,
        detached.seq,
        previous.seq,
        forged,
      ];
      for (const seq of rejected) unchanged(f, t, waiverArgs(t, seq), /review|L3|评审/i);
      for (const seq of rejected.filter(
        (seq) =>
          !reviews(f, t).some(
            (row: { seq: number; risk?: string }) =>
              row.seq === seq && (row.risk === "L1" || row.risk === "L2"),
          ),
      )) {
        unchanged(f, t, [...waiverArgs(t, seq), "--disposition", "wont_fix"], /review|评审/i);
      }
      const prior = reviews(f, t);
      const registeredHead = repo.head();
      const boundHead = { repo: repo.name, branch: repo.branch, head_sha: registeredHead };
      expect(t.status().repos).toContainEqual(expect.objectContaining(boundHead));
      const movedHead = change(repo, "Change without updating ledger attachment");
      expect(movedHead).not.toBe(registeredHead);
      expect(t.status().repos).toContainEqual(expect.objectContaining(boundHead));
      const prefixWaiver = waive(f, t, current.seq);
      expect(listWaivers(f, t)).toContainEqual(
        expect.objectContaining({ waiver_id: prefixWaiver, head: registeredHead }),
      );
      expect(reviews(f, t)).toEqual(prior);
      waive(f, t, review(f, t, "blocked", { risk: "L3" }).seq);
    });
  },
  timeout,
);

test(
  "W3 two attached branches in one repo are distinguished by review sequence",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const other = f.checkout(repo, "other-branch", repo.head());
      change(other, "Second branch candidate");
      const t = f.open(repo, "waiver-branch", "local", [other]);
      const first = review(f, t, "blocked", { risk: "L3" });
      const second = review(f, t, "blocked", { risk: "L3", repo: other });
      const id = waive(f, t, second.seq);
      expect(listWaivers(f, t)).toMatchObject([
        {
          waiver_id: id,
          branch: other.branch,
          head: other.head(),
          review_seq: second.seq,
        },
      ]);
      f.approve(id);
      expect(listWaivers(f, t)).toMatchObject([{ waiver_id: id, status: "APPROVED" }]);
      const view = readiness(f, t);
      expect(view.bindings).toContainEqual(
        expect.objectContaining({ branch: repo.branch, head: repo.head() }),
      );
      expect(view.bindings).toContainEqual(
        expect.objectContaining({ branch: other.branch, head: other.head() }),
      );
      expect(view.missing.join("\n")).toMatch(finding(first.seq));
      expect(view.missing.join("\n")).not.toMatch(finding(second.seq));
    });
  },
  timeout,
);

test(
  "W4 one list includes both waiver categories and revoke preserves the review",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ endpoint: "push", passes: true });
      configure(f, ["staging"]);
      const t = f.open(f.initRepo("service"), "mixed-waiver-list", "push");
      const other = f.open(f.initRepo("sibling"), "unrelated-waivers", "push");
      const bw = createWaiver(f, t, "staging");
      const rw = waive(f, t, review(f, t, "blocked", { risk: "L3" }).seq);
      const unrelated = waive(f, other, review(f, other, "blocked", { risk: "L3" }).seq);
      const original = reviews(f, t);
      const ids = (rows: { waiver_id: string }[]) => rows.map((row) => row.waiver_id).sort();
      expect(ids(f.ledger("waiver", "list"))).toEqual([bw, rw, unrelated].sort());
      expect(ids(listWaivers(f, t))).toEqual([bw, rw].sort());

      f.ledger("waiver", "revoke", bw);
      const revokeReason = "Risk was reassessed after a rollout change";
      f.ledger("waiver", "revoke", rw, "--reason", revokeReason);
      expect(listWaivers(f, t)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ waiver_id: bw, status: "REVOKED" }),
          expect.objectContaining({ waiver_id: rw, status: "REVOKED" }),
        ]),
      );
      expect(waiverEvents(t, "BASELINE_WAIVER_REVOKED")).toMatchObject([{ payload: { waiver_id: bw } }]);
      expect(waiverEvents(t, "RISK_WAIVER_REVOKED")).toMatchObject([
        {
          payload: { waiver_id: rw, reason: revokeReason },
        },
      ]);
      expect(reviews(f, t)).toEqual(original);
    });
  },
  timeout,
);

for (const [verb, separator] of [
  ["批准", " "],
  ["approve", ", "],
] as const) {
  test(
    `A1 ${verb} accepts one mixed list only from a single-line root prompt`,
    () => {
      withLifecycle(candidate, (f) => {
        f.configure({ endpoint: "push", passes: true });
        configure(f, ["staging"]);
        const t = f.open(f.initRepo("service"), "mixed-approval", "push");
        const baseline = createWaiver(f, t, "staging");
        const first = waive(f, t, review(f, t, "blocked", { risk: "L3" }).seq);
        const second = waive(f, t, review(f, t, "blocked", { risk: "L3", role: "business" }).seq);
        const excluded = waive(f, t, review(f, t, "blocked", { risk: "L3", role: "comments" }).seq);
        const prompt = verb + " " + [first, baseline, second].join(separator);
        const submit = (prompt: string, agent_id?: string) =>
          f.s.hook("UserPromptSubmit", {
            session_id: "fixture-main",
            prompt,
            ...(agent_id ? { agent_id } : {}),
          });
        const before = { events: t.events(), waivers: listWaivers(f, t) };
        const hintText = (result: ReturnType<typeof submit>) => {
          expect(
            result.every((hook) => hook.code === 0),
            JSON.stringify(result),
          ).toBe(true);
          return result.map((hook) => hook.text).join("\n");
        };
        const malformed = [
          [`<request_user_input><answer>批准 ${baseline}</answer></request_user_input>`, baseline],
          [JSON.stringify({ answers: { approval: { answers: ["批准 " + first] } } }), first],
          ["Please approve " + first, first],
          [verb + " " + first + "\n" + verb + " " + baseline, first],
          [prompt + "\n", second],
        ];
        for (const [message, id] of malformed) {
          const text = hintText(submit(message));
          expect(text).toMatch(/聊天框.*单独发送.*一行/);
          expect(text).toContain("批准 " + id);
        }
        expect(hintText(submit(malformed[0][0], "fixture-child-agent"))).not.toContain("聊天框");
        const absent = f.s.hook("UserPromptSubmit", { prompt: malformed[0][0] });
        expect(hintText(absent)).not.toContain("聊天框");
        expect(hintText(submit("Check bw-0101-0000 and rw-0101-0000"))).not.toContain("聊天框");
        expect({ events: t.events(), waivers: listWaivers(f, t) }).toEqual(before);

        const output = submit(prompt);
        expect(
          output.every((hook) => hook.code === 0),
          JSON.stringify(output),
        ).toBe(true);
        const text = output.map((hook) => hook.text).join("\n");
        for (const id of [first, baseline, second]) {
          expect(text.match(new RegExp(id + " APPROVED", "g"))).toHaveLength(1);
        }
        const baselineEvents = waiverEvents(t, "BASELINE_WAIVER_APPROVED");
        const riskEvents = waiverEvents(t, "RISK_WAIVER_APPROVED");
        expect(baselineEvents.map((event) => event.payload.waiver_id)).toEqual([baseline]);
        expect(riskEvents.map((event) => event.payload.waiver_id).sort()).toEqual([first, second].sort());
        const rows = listWaivers(f, t);
        for (const event of [...baselineEvents, ...riskEvents]) {
          expect(rows).toContainEqual(
            expect.objectContaining({
              waiver_id: event.payload.waiver_id,
              status: "APPROVED",
              approval_seq: event.seq,
            }),
          );
        }
        expect(rows).toContainEqual(expect.objectContaining({ waiver_id: excluded, status: "PENDING" }));
        expect(hintText(submit(malformed[0][0]))).not.toContain("聊天框");
        expect(hintText(submit(malformed[1][0]))).not.toContain("聊天框");
        expect(listWaivers(f, t)).toEqual(rows);
      });
    },
    timeout,
  );
}

test(
  "A2 an approval clears exactly its finding and preserves independent delivery gates",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true, endpoint: "push" });
      setRoles(f, ["quality", "business", "comments"]);
      configure(f, ["staging"]);
      const t = f.open(f.initRepo("service"), "waiver-readiness", "push");
      verify(f, t);
      const quality = review(f, t, "blocked", { risk: "L3" });
      const business = review(f, t, "blocked", { risk: "L3", role: "business" });
      const qualityId = waive(f, t, quality.seq);
      const businessId = waive(f, t, business.seq);
      const original = reviews(f, t);
      const frozen = waiverEvents(t, "SPEC_FROZEN");
      const initial = diagnostics(f, t);
      expect(initial).toMatch(finding(quality.seq));
      expect(initial).toMatch(finding(business.seq));
      expect(initial).toContain("comments");
      expect(initial).toContain("staging");

      f.approve(qualityId);
      const afterFirst = diagnostics(f, t);
      expect(afterFirst).not.toMatch(finding(quality.seq));
      expect(afterFirst).toMatch(finding(business.seq));
      expect(afterFirst).toContain("comments");
      expect(afterFirst).toContain("staging");
      expect(reviews(f, t)).toEqual(original);

      record(f, t, "staging");
      expect(diagnostics(f, t)).not.toContain("staging");
      review(f, t, "pass", { role: "comments" });
      const last = diagnostics(f, t);
      expect(last).toMatch(finding(business.seq));
      expect(last).not.toContain("comments");

      f.approve(businessId);
      expect(ready(f, t).bindings).toContainEqual(
        expect.objectContaining({
          repo: t.repo.name,
          branch: t.repo.branch,
          head: t.repo.head(),
          required_review_roles: ["quality", "business", "comments"],
        }),
      );
      expect(reviews(f, t).slice(0, original.length)).toEqual(original);
      expect(reviews(f, t)).toHaveLength(original.length + 1);
      expect(waiverEvents(t, "SPEC_FROZEN")).toEqual(frozen);
    });
  },
  timeout,
);

test(
  "A2 approval cannot cover the same role's earlier unreviewed commits",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      setRoles(f, ["quality"]);
      const t = f.open(f.initRepo("service"), "waiver-range");
      const prefix = t.repo.head();
      change(t.repo, "Review only this suffix");
      verify(f, t);
      const reviewed = review(f, t, "blocked", { risk: "L3", base: prefix });
      f.approve(waive(f, t, reviewed.seq));
      const gap = diagnostics(f, t);
      expect(gap).not.toMatch(finding(reviewed.seq));
      expect(gap).toContain("quality");
      expect(gap).toContain(t.repo.base.slice(0, 7));
      expect(gap).toContain(prefix.slice(0, 7));
      review(f, t, "pass");
      ready(f, t);
    });
  },
  timeout,
);

for (const invalidation of ["revoke", "freeze"] as const) {
  test(
    `A3 ${invalidation} invalidates a risk approval and a current qualifying review restores readiness`,
    () => {
      withLifecycle(candidate, (f) => {
        f.configure({ passes: true });
        setRoles(f, ["quality", "business"]);
        const t = f.open(f.initRepo("service"), "waiver-invalidation");
        const beforeHead = t.repo.head();
        const beforeFreeze = t.status().spec.freeze_seq;
        const reviewed = review(f, t, "blocked", { risk: "L3" });
        const original = reviews(f, t);
        const id = waive(f, t, reviewed.seq);
        f.approve(id);
        const approval = waiverEvents(t, "RISK_WAIVER_APPROVED");
        expect(approval).toHaveLength(1);
        review(f, t, "pass", { role: "business" });
        verify(f, t);
        ready(f, t);

        if (invalidation === "revoke") {
          f.ledger("waiver", "revoke", id);
        } else {
          expect(t.amend()).toBeGreaterThan(beforeFreeze);
          expect(t.repo.head()).toBe(beforeHead);
          review(f, t, "pass", { role: "business" });
          verifyAfterRefreeze(f, t);
        }
        const gaps = diagnostics(f, t);
        expect(gaps).toContain("quality");
        expect(gaps).not.toContain("business");
        if (invalidation === "freeze") {
          expect(gaps).not.toMatch(finding(reviewed.seq));
        } else {
          expect(gaps).toMatch(finding(reviewed.seq));
        }
        expect(waiverEvents(t, "RISK_WAIVER_APPROVED")).toEqual(approval);
        expect(listWaivers(f, t)).toMatchObject([
          { waiver_id: id, status: invalidation === "revoke" ? "REVOKED" : "APPROVED" },
        ]);
        expect(reviews(f, t).slice(0, original.length)).toEqual(original);

        review(f, t, "pass", { note: `Independently checked finding #${reviewed.seq}` });
        ready(f, t);
      });
    },
    timeout,
  );
}

test(
  "a normal push close records the exact risk approval and keeps it after later revocation",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true, endpoint: "push" });
      setRoles(f, ["quality"]);
      const repo = f.initRepo("service");
      const branch = f.checkout(repo, "feat/waived-review", repo.head());
      const t = f.open(branch, "closed-review-waiver", "push");
      const blocked = review(f, t, "blocked", { risk: "L3" });
      const id = waive(f, t, blocked.seq);
      f.approve(id);
      verify(f, t);
      branch.git("push", "origin", branch.branch);
      f.ledger("push-sync", t.id, "--repo", branch.name);
      const binding = {
        repo: branch.name,
        branch: branch.branch,
        head_sha: branch.head(),
        freeze_seq: t.status().spec.freeze_seq,
      };
      const accepted = [{ waiver_id: id, review_seq: blocked.seq, role: "quality", status: "APPROVED" }];

      expect(success(t.close()).task.status).toBe("CLOSED");
      const closed = waiverEvents(t, "TASK_CLOSED");
      expect(closed).toHaveLength(1);
      expect(closed[0].payload.gate_snapshot).toMatchObject({
        endpoint: "push",
        force_incomplete: false,
        readiness: { state: "pass", missing: [] },
        attachments: [{ ...binding, stages: { review: { state: "pass" } }, review_waivers: accepted }],
      });

      f.ledger("waiver", "revoke", id);
      expect(listWaivers(f, t)).toMatchObject([{ waiver_id: id, status: "REVOKED" }]);
      expect(waiverEvents(t, "TASK_CLOSED")).toEqual(closed);
      const ledger = new Ledger(f.s.work, { readonly: true });
      try {
        expect(task(ledger, t.id)).toMatchObject({
          closure: { status: "available" },
          reviews: [{ ...binding, review_waivers: accepted, result: [{ role: "quality", status: "fail" }] }],
        });
      } finally {
        ledger.closeDb();
      }
    });
  },
  timeout,
);

test(
  "revoking a risk approval before close prevents its use and capture",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      setRoles(f, ["quality"]);
      const t = f.open(f.initRepo("service"), "revoked-review-close");
      const blocked = review(f, t, "blocked", { risk: "L3" });
      const id = waive(f, t, blocked.seq);
      f.approve(id);
      verify(f, t);
      ready(f, t);

      f.ledger("waiver", "revoke", id);
      t.unready(finding(blocked.seq));
      expect(waiverEvents(t, "TASK_CLOSED")).toEqual([]);

      review(f, t, "pass", { note: `Independently checked finding #${blocked.seq}` });
      expect(success(t.close()).task.status).toBe("CLOSED");
      const closed = waiverEvents(t, "TASK_CLOSED");
      expect(closed).toHaveLength(1);
      expect(closed[0].payload.gate_snapshot).toMatchObject({
        readiness: { state: "pass", missing: [] },
        attachments: [{ repo: t.repo.name, stages: { review: { state: "pass" } }, review_waivers: [] }],
      });
    });
  },
  timeout,
);

const fullRoles = ["business", "quality", "simplify", "comments"];

function dispositionTask(f: Fixture, id: string) {
  f.configure({ passes: true });
  setRoles(f, fullRoles, "full");
  return f.open(f.initRepo("service"), id, "local", [], undefined, "full");
}

function refreeze(f: Fixture, t: Task, scope: "test_spec" | "tech_spec") {
  f.ledger("amend", t.id, "--scope", scope, "--reason", "Refine the fixture specification");
  const name = scope === "test_spec" ? "test-spec" : "tech-spec";
  f.s.privateFile(
    `.workbench/specs/${t.id}/${name}.md`,
    "Preserve the original fixture contract and refine the checks.\n",
  );
  f.ledger("freeze", t.id, "--lock-tests", "contract.txt");
}

test(
  "W01 wont_fix covers native L1–L3 only after individual human approvals",
  () => {
    withLifecycle(candidate, (f) => {
      const t = dispositionTask(f, "wont-fix-approval");
      verify(f, t);
      const requests = [
        {
          role: "business",
          risk: "L1",
          impact: "Redline: incorrect account authorization",
          disposition: "wont_fix",
        },
        { role: "quality", risk: "L2", impact: "Unexpected loss of draft data", disposition: "wont_fix" },
        { role: "simplify", risk: "L3", impact: "Additional maintenance overhead", disposition: "wont_fix" },
        {
          role: "comments",
          risk: "L3",
          impact: "Incomplete operational guidance",
          disposition: "risk_waiver",
        },
      ] as const;
      const accepted = requests.map(({ role, risk, impact, disposition }) => {
        const reviewed = review(f, t, "blocked", { role, risk, note: impact, body: "# Findings\n" + impact });
        const args = waiverArgs(t, reviewed.seq);
        if (disposition === "wont_fix") args.push("--disposition", disposition);
        const raw = f.call("ledger", ...args);
        const row = success(raw);
        const report = reviews(f, t).find((entry: { seq: number }) => entry.seq === reviewed.seq);
        expect(row).toMatchObject({
          task_id: t.id,
          repo: t.repo.name,
          branch: t.repo.branch,
          review_seq: reviewed.seq,
          role,
          report_sha256: report.report_sha256,
          reason,
          revisit,
          risk,
          disposition,
          status: "PENDING",
        });
        if (risk !== "L3") {
          expect(raw.out + raw.err).toContain(risk);
          expect(raw.out + raw.err).toContain(impact);
        }
        expect(diagnostics(f, t)).toMatch(finding(reviewed.seq));
        return { seq: reviewed.seq, id: row.waiver_id as string, role, risk, disposition, impact };
      });
      const first = accepted[0];
      unchanged(f, t, ["waiver", "approve", first.id], /waiver|approve|human|approval/i, true);
      expect(waiverEvents(t, "RISK_WAIVER_APPROVED")).toEqual([]);
      f.s.hook("UserPromptSubmit", {
        session_id: "fixture-main",
        agent_id: "fixture-child-agent",
        prompt: "批准 " + first.id,
      });
      expect(waiverEvents(t, "RISK_WAIVER_APPROVED")).toEqual([]);
      for (const [index, item] of accepted.entries()) {
        const result = f.s.hook("UserPromptSubmit", {
          session_id: "fixture-main",
          prompt: (index % 2 === 0 ? "批准 " : "approve ") + item.id,
        });
        const text = result.map((hook) => hook.text).join("\n");
        expect(text).toContain(item.id + " APPROVED");
        if (item.risk !== "L3") {
          expect(text).toContain(item.risk);
          expect(text).toContain(item.impact);
        }
        const approval = waiverEvents(t, "RISK_WAIVER_APPROVED").find(
          (event) => event.payload.waiver_id === item.id,
        )!;
        expect(approval).toMatchObject({ actor: "human" });
        expect(listWaivers(f, t)).toContainEqual(
          expect.objectContaining({
            waiver_id: item.id,
            approval_seq: approval.seq,
            status: "APPROVED",
          }),
        );
        const view = readiness(f, t);
        expect(view.missing.join("\n")).not.toMatch(finding(item.seq));
        for (const pending of accepted.slice(index + 1))
          expect(view.missing.join("\n")).toMatch(finding(pending.seq));
      }
      ready(f, t);
    });
  },
  timeout,
);

test(
  "W02 accepted reviews span HEAD and stable floors while new review sequences and moved floors stay blocked",
  () => {
    withLifecycle(candidate, (f) => {
      const t = dispositionTask(f, "wont-fix-lifetime");
      const entries = [
        { role: "business", risk: "L1", disposition: "wont_fix" },
        { role: "quality", risk: "L2", disposition: "wont_fix" },
        { role: "simplify", risk: "L3", disposition: undefined },
      ] as const;
      const initial = entries.map(({ role, risk, disposition }) => {
        const { seq } = review(f, t, "blocked", { role, risk });
        const id = waive(f, t, seq, disposition);
        f.approve(id);
        return { seq, id, role };
      });
      review(f, t, "pass", { role: "comments" });
      verify(f, t);
      ready(f, t);
      const checkEffective = (expected: string[]) => {
        const active = (
          readiness(f, t) as ReturnType<typeof ready> & { review_waivers: { waiver_id: string }[] }
        ).review_waivers;
        expect(active.map(({ waiver_id }) => waiver_id).sort()).toEqual([...expected].sort());
      };
      const all = initial.map(({ id }) => id);
      checkEffective(all);
      const firstHead = t.repo.head();
      change(t.repo, "Unrelated candidate update");
      verify(f, t);
      const gap = diagnostics(f, t);
      checkEffective(all);
      for (const { seq, role } of initial) {
        expect(gap).not.toMatch(finding(seq));
        expect(gap).toContain(role);
      }
      for (const role of fullRoles) review(f, t, "pass", { role, base: firstHead });
      ready(f, t);

      refreeze(f, t, "test_spec");
      verifyAfterRefreeze(f, t);
      ready(f, t);
      checkEffective(all);
      refreeze(f, t, "tech_spec");
      verifyAfterRefreeze(f, t);
      const missing = diagnostics(f, t);
      checkEffective([initial[0].id]);
      expect(missing).toContain("quality");
      expect(missing).toContain("simplify");
      expect(missing).not.toContain("business");
      expect(missing).not.toContain("comments");
      review(f, t, "pass", { role: "quality" });
      review(f, t, "pass", { role: "simplify" });
      ready(f, t);

      const beforeNew = t.repo.head();
      change(t.repo, "Candidate regression");
      const severe = review(f, t, "blocked", {
        role: "business",
        risk: "L1",
        base: beforeNew,
        body: "A newer and more severe finding introduced by the candidate regression.",
      });
      const newReport = reviews(f, t).at(-1);
      expect(newReport.report_sha256).not.toBe(
        reviews(f, t).find((r: { seq: number }) => r.seq === initial[0].seq).report_sha256,
      );
      for (const role of fullRoles.filter((role) => role !== "business"))
        review(f, t, "pass", { role, base: beforeNew });
      verify(f, t);
      const blocked = diagnostics(f, t);
      checkEffective([initial[0].id]);
      expect(blocked).toMatch(finding(severe.seq));
      expect(blocked).not.toMatch(finding(initial[0].seq));
      const newId = waive(f, t, severe.seq, "wont_fix");
      f.approve(newId);
      ready(f, t);
      f.ledger("waiver", "revoke", newId);
      checkEffective([initial[0].id]);
      expect(diagnostics(f, t)).toMatch(finding(severe.seq));
      const approvals = waiverEvents(t, "RISK_WAIVER_APPROVED");
      expect(approvals.map((event) => event.payload.waiver_id)).toEqual([
        ...initial.map(({ id }) => id),
        newId,
      ]);
      f.approve(waive(f, t, severe.seq, "wont_fix"));
      ready(f, t);
      f.ledger("cancel", t.id, "--reason", "Release the fixture branch for an independent task");
      const next = f.open(t.repo, "unrelated-wont-fix", "local", [], undefined, "full");
      const otherReview = review(f, next, "blocked", { role: "business", risk: "L1" });
      for (const role of fullRoles.filter((role) => role !== "business")) review(f, next, "pass", { role });
      verify(f, next);
      expect(diagnostics(f, next)).toMatch(finding(otherReview.seq));
      expect(listWaivers(f, next)).toEqual([]);
      f.approve(waive(f, next, otherReview.seq, "wont_fix"));
      ready(f, next);
    });
  },
  timeout,
);

test(
  "W03 active dispositions remain identifiable in readiness, memory, local close and archives",
  () => {
    withLifecycle(candidate, (f) => {
      const t = dispositionTask(f, "wont-fix-delivery");
      const requests = [
        { role: "business", risk: "L1", disposition: "wont_fix" },
        { role: "quality", risk: "L3", disposition: "risk_waiver" },
        { role: "simplify", risk: "L2", disposition: "wont_fix" },
      ] as const;
      const rows = requests.map(({ role, risk, disposition }) => {
        const { seq } = review(f, t, "blocked", { role, risk });
        const id = waive(f, t, seq, disposition === "wont_fix" ? disposition : undefined);
        f.approve(id);
        return {
          repo: t.repo.name,
          branch: t.repo.branch,
          waiver_id: id,
          review_seq: seq,
          role,
          risk,
          disposition,
          reason,
          revisit,
          effective: true,
          status: "APPROVED",
          approval_seq: waiverEvents(t, "RISK_WAIVER_APPROVED").find(
            (event) => event.payload.waiver_id === id,
          )!.seq,
        };
      });
      const expired = rows[2];
      f.ledger("waiver", "revoke", expired.waiver_id);
      const assertActive = (items: unknown[]) => {
        expect(items).toHaveLength(2);
        for (const row of rows.slice(0, 2)) expect(items).toContainEqual(expect.objectContaining(row));
        expect(items).not.toContainEqual(expect.objectContaining({ waiver_id: expired.waiver_id }));
      };
      expect(diagnostics(f, t)).toMatch(finding(expired.review_seq));
      t.unready(finding(expired.review_seq));
      review(f, t, "pass", {
        role: "simplify",
        note: `Independently checked finding #${expired.review_seq}`,
      });
      review(f, t, "pass", { role: "comments" });
      t.unready(/Missing completed verification/);
      verify(f, t);
      const gate = ready(f, t) as ReturnType<typeof ready> & { review_waivers: unknown[] };
      assertActive(gate.review_waivers);
      const memory = f.ledger("memory", t.id, "--json");
      assertActive(memory.review_waivers);
      const closed = success(t.close());
      expect(closed.task.status).toBe("CLOSED");
      const closeEvent = waiverEvents(t, "TASK_CLOSED")[0];
      const attachment = closeEvent.payload.gate_snapshot.attachments[0];
      expect(attachment.review_waivers).toHaveLength(2);
      for (const { repo: _repo, branch: _branch, ...row } of rows.slice(0, 2)) {
        expect(attachment.review_waivers).toContainEqual(expect.objectContaining(row));
      }
      const audit = JSON.parse(f.s.read(`.workbench/audit/${t.id}/summary.json`));
      assertActive(audit.review_waivers);
      expect(readFileSync(closed.archivePath, "utf8")).toContain("## Accepted review dispositions");
      const ledger = new Ledger(f.s.work);
      try {
        const archived = readFileSync(ledger.exportArchive(t.id), "utf8");
        const section = archived.match(/## Accepted review dispositions[^\n]*\n([\s\S]*?)(?=\n## |$)/i)?.[1];
        expect(section).toBeDefined();
        for (const row of rows.slice(0, 2)) {
          for (const value of [
            row.waiver_id,
            row.role,
            row.risk,
            row.disposition,
            row.reason,
            row.revisit,
            row.review_seq,
            row.approval_seq,
          ]) {
            expect(section).toContain(String(value));
          }
        }
        expect(section).not.toContain(expired.waiver_id);
        expect(archived).toContain(expired.waiver_id);
        expect(archived).toContain("RISK_WAIVER_REVOKED");
        expect(reviews(f, t).filter((r: { status: string }) => r.status === "blocked")).toHaveLength(3);
      } finally {
        ledger.closeDb();
      }
    });
  },
  timeout,
);
