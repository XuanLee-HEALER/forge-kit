import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  captureEvidence,
  type Evidence,
  type StageResult,
} from "../../src/ledger/archive-facts/summary-evidence";
import { deliveryStart } from "../../src/ledger/archive/summary-stage-results";
import { stageClassifier } from "../../src/ledger/archive/summary-stages";
import { Ledger } from "../../src/ledger/ledger";
import { previewInstance } from "../../src/instance-registry/registry";
import { startUiServer } from "../../src/ui/http/server";
import { taskPath } from "../ui/http-fixture";
import { checkSpecAndTestLocks } from "../../src/guard/spec-lock";
import { loadWorkbenchConfig } from "../../src/workbench/config";
import { shellInput } from "../guard/lock-load-fixture";
import { refusal, success } from "../helpers/lifecycle-fixture";
import {
  type PhaseFixture,
  type PhaseTask,
  withAsyncPhaseFixture,
  withPhaseFixture,
} from "../helpers/phase-checkpoint";

const roles = ["business", "comments", "quality", "simplify"] as const;
type Role = (typeof roles)[number];
type Repo = PhaseFixture["primary"];
type Change = { scope: string; repos?: Repo[] };
type Floors = Record<Role, number>;
const reason = "Fixture contract revision";
const timeout = 180_000;
const spec = (f: PhaseFixture, t: PhaseTask) => f.ledger("spec-status", t.id);
const amendments = (t: PhaseTask) => t.events().filter((event) => event.event_type === "SPEC_AMENDED");
const amend = (f: PhaseFixture, t: PhaseTask, change: Change) =>
  f.ledger(
    "amend",
    t.id,
    "--scope",
    change.scope,
    "--reason",
    reason,
    ...(change.repos ?? []).flatMap((r) => ["--repo", r.name]),
  );
const floors = (seq: number) => Object.fromEntries(roles.map((role) => [role, seq])) as Floors;
const selectedRoles = (scope: string): readonly Role[] =>
  scope === "requirement" || scope === "invariant"
    ? roles
    : scope === "tech_spec"
      ? ["quality", "simplify"]
      : [];

function record(t: PhaseTask, r: Repo, role: Role, base = r.base, ...args: string[]) {
  const result = success(
    t.reviewRecord(r, role, "--base", base, "--head", r.head(), "--status", "pass", ...args),
  );
  return JSON.parse(result.payload_json).meta.review_floor_seq as number;
}

function pending(t: PhaseTask, r: Repo, selected: readonly Role[], base = r.base) {
  const expected = selected.length
    ? [expect.objectContaining({ base, head: r.head(), roles: [...selected] })]
    : [];
  const plan = t.plan(r);
  expect(plan.pending_ranges).toEqual(expected);
  expect(plan.dispatch_ranges).toEqual(expected);
}

function ready(f: PhaseFixture, t: PhaseTask, expected: boolean) {
  const result = f.call("ledger", "readiness", t.id, "--json");
  expect(result.code, result.err + result.out).toBe(expected ? 0 : 1);
  const view = JSON.parse(result.out);
  expect(view.ready).toBe(expected);
  return view.missing;
}

function closeRefused(f: PhaseFixture, t: PhaseTask, role: Role, r: Repo, from: string) {
  const before = t.events();
  const result = f.call("ledger", "close", t.id);
  refusal(result, new RegExp(role));
  expect(result.out + result.err).toContain(r.name);
  expect(result.out + result.err).toContain(from.slice(0, 7));
  expect(t.status().task.status).toBe("OPEN");
  expect(t.events()).toEqual(before);
}

test(
  "T01 amend validates the complete repo selection before writing a revision or unlocking tests",
  () => {
    withPhaseFixture(
      (f) => {
        const { primary: a, sibling: b, tertiary: unattached } = f;
        if (!unattached) throw new Error("Missing unattached fixture repository");
        const t = f.open("repository-selection", [a, b]);
        const locks = () =>
          [a, b].map((r) =>
            checkSpecAndTestLocks(
              f.s.work,
              shellInput(f.s, `printf changed > ${r.name}/contract.txt`),
              loadWorkbenchConfig(f.s.work),
            ),
          );
        const before = { events: t.events(), spec: spec(f, t), locks: locks() };
        for (const value of before.locks) expect(value).toContain(t.id);
        const args = ["ledger", "amend", t.id, "--scope", "invariant", "--reason", reason];
        for (const selection of [
          [""],
          ["../"],
          [unattached.name],
          ["missing-space"],
          [a.name, "missing-space"],
          ["missing-space", b.name],
        ]) {
          const result = f.call(...args, ...selection.flatMap((r) => ["--repo", r]));
          expect(result.code, result.out + result.err).not.toBe(0);
          expect({ events: t.events(), spec: spec(f, t), locks: locks() }).toEqual(before);
        }
        success(f.call(...args, "--repo", b.name, "--repo", a.name, "--repo", `./${a.name}`));
        expect(amendments(t)).toHaveLength(1);
        expect(JSON.parse(amendments(t)[0].payload_json)).toMatchObject({
          scope: "invariant",
          reason,
          repos: [a.name, b.name].sort(),
        });
        t.freeze();
        amend(f, t, { scope: "tech_spec" });
        expect(amendments(t)).toHaveLength(2);
        expect(JSON.parse(amendments(t)[1].payload_json)).not.toHaveProperty("repos");
        t.freeze();
        // The CLI opens the persisted ledger on every read, including the legacy-shaped event.
        const expected = spec(f, t).review_floor_seq;
        for (const r of [a, b]) {
          r.commit("candidate.txt");
          for (const role of roles) expect(record(t, r, role)).toBe(expected[role]);
        }
      },
      [...roles],
      true,
    );
  },
  timeout,
);

function matrixCase(kind: "local" | "global-tech" | "global-requirement", reverse = false) {
  withPhaseFixture(
    (f) => {
      const { primary: a, sibling: b, tertiary: c } = f;
      if (!c) throw new Error("Missing fixture repository");
      const repos = [a, b, c];
      const t = f.open("repository-matrix", repos);
      const initial = spec(f, t).freeze_seq;
      const matrix = new Map(repos.map((r) => [r, floors(initial)]));
      for (const r of repos) {
        r.commit("candidate.txt");
        t.review(r);
      }
      const applyRound = (changes: Change[], rejectFreeze = false) => {
        for (const change of changes) amend(f, t, change);
        if (changes.some((change) => change.scope === "addendum")) {
          f.s.privateFile(
            `.workbench/specs/${t.id}/addendum.md`,
            "# Addendum\n\nPreserve source diagnostics.\n",
          );
        }
        if (rejectFreeze) {
          const events = t.events();
          const old = spec(f, t);
          expect(f.call("ledger", "freeze", t.id).code).not.toBe(0);
          expect(t.events()).toEqual(events);
          expect(spec(f, t).review_floor_seq).toEqual(old.review_floor_seq);
        }
        const seq = t.freeze();
        const affected = new Map(repos.map((r) => [r, new Set<Role>()]));
        for (const change of changes)
          for (const r of change.repos ?? repos) {
            for (const role of selectedRoles(change.scope)) {
              matrix.get(r)![role] = seq;
              affected.get(r)!.add(role);
            }
          }
        const aggregate = Object.fromEntries(
          roles.map((role) => [role, Math.max(...repos.map((r) => matrix.get(r)![role]))]),
        );
        expect(spec(f, t).review_floor_seq).toEqual(aggregate);
        expect(t.memory().spec.review_floor_seq).toEqual(aggregate);
        for (const r of repos) {
          pending(
            t,
            r,
            roles.filter((role) => affected.get(r)!.has(role)),
          );
          for (const role of roles) expect(record(t, r, role)).toBe(matrix.get(r)![role]);
          pending(t, r, []);
        }
        const persisted = t
          .events()
          .filter((event) => event.seq > seq && event.event_type === "EVIDENCE_CAPTURED");
        expect(persisted).toHaveLength(repos.length * roles.length);
        for (const event of persisted) {
          const { meta } = JSON.parse(event.payload_json);
          const repo = repos.find((r) => r.name === event.repo)!;
          expect(meta.review_floor_seq).toBe(matrix.get(repo)![meta.role as Role]);
        }
        expect(spec(f, t).review_floor_seq).toEqual(aggregate);
      };
      const first: Change[] = [
        { scope: "requirement", ...(kind !== "global-requirement" && { repos: [a] }) },
        { scope: "tech_spec", ...(kind !== "global-tech" && { repos: [b, b] }) },
        { scope: "tech_spec", repos: [a] },
      ];
      applyRound(reverse ? first.toReversed() : first, true);
      applyRound([{ scope: "invariant", repos: [b] }]);
      applyRound([
        { scope: "test_spec", repos: [a] },
        { scope: "addendum", repos: [c] },
      ]);
    },
    [...roles],
    true,
  );
}

for (const [kind, reverse] of [
  ["local", false],
  ["local", true],
  ["global-tech", false],
  ["global-requirement", false],
] as const) {
  test(
    `T02 per-repository role-watermark sequence: ${kind}${reverse ? " reversed" : ""}`,
    () => matrixCase(kind, reverse),
    timeout,
  );
}

test(
  "T04 sibling review remains valid until its head advances and requires only the new range",
  () => {
    withPhaseFixture(
      (f) => {
        const { primary: a, sibling: b } = f;
        const t = f.open("incremental-sibling", [a, b]);
        a.commit("first.txt");
        const b1 = b.commit("first.txt");
        t.review(a);
        t.review(b);
        const original = spec(f, t).freeze_seq;
        amend(f, t, { scope: "requirement", repos: [a] });
        const next = t.freeze();
        pending(t, a, roles);
        pending(t, b, []);
        for (const role of roles) expect(record(t, a, role)).toBe(next);
        const b2 = b.commit("second.txt");
        pending(t, b, roles, b1);
        for (const role of roles.filter((role) => role !== "comments"))
          expect(record(t, b, role, b1)).toBe(original);
        success(t.verify(a));
        success(t.verify(b));
        pending(t, b, ["comments"], b1);
        const missing = ready(f, t, false);
        expect(missing.join("\n")).toMatch(/comments/);
        expect(missing.join("\n")).toContain(b1.slice(0, 7));
        expect(missing.join("\n")).toContain(b2.slice(0, 7));
        closeRefused(f, t, "comments", b, b1);
        expect(record(t, b, "comments", b1)).toBe(original);
        expect(ready(f, t, true)).toEqual([]);
        expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
      },
      [...roles],
    );
  },
  timeout,
);

test(
  "T03 live and closed read ends agree on the single outstanding role across mixed repository floors",
  async () => {
    await withAsyncPhaseFixture(
      async (f) => {
        const { primary: a, sibling: b, tertiary: c } = f;
        if (!c) throw new Error("Missing fixture repository");
        const repos = [a, b, c];
        const t = f.open("repository-readiness", repos);
        for (const r of repos) {
          r.commit("first.txt");
          t.review(r);
        }
        const initial = spec(f, t).freeze_seq;
        amend(f, t, { scope: "requirement", repos: [a] });
        amend(f, t, { scope: "tech_spec", repos: [b] });
        const current = t.freeze();
        expect(spec(f, t).review_floor_seq).toEqual(floors(current));
        t.start("integration");
        pending(t, a, roles);
        pending(t, b, ["quality", "simplify"]);
        pending(t, c, []);
        for (const role of roles.filter((role) => role !== "comments"))
          expect(record(t, a, role)).toBe(current);
        for (const role of roles)
          expect(record(t, b, role)).toBe(selectedRoles("tech_spec").includes(role) ? current : initial);
        for (const r of repos) success(t.verify(r));
        pending(t, a, ["comments"]);
        pending(t, b, []);
        pending(t, c, []);
        const missing = ready(f, t, false);
        expect(missing).toHaveLength(1);
        expect(missing[0]).toContain("comments");
        expect(missing[0]).toContain(a.name);
        closeRefused(f, t, "comments", a, a.base);
        const phase = t.phaseJson("status");
        expect(t.memory().phase).toEqual(phase);
        expect(t.memory().spec.review_floor_seq).toEqual(floors(current));
        expect(t.memoryFile()).toContain(a.name);
        expect(t.phaseJson("list")).toBeDefined();
        const instance = previewInstance(f.s.work).id;
        const server = startUiServer({
          host: "127.0.0.1",
          port: 0,
          staticRoot: f.s.work,
          registryPath: join(f.s.root, "registry.json"),
          previewRoot: f.s.work,
        });
        const detail = async () => {
          const response = await fetch(`http://127.0.0.1:${server.port}` + taskPath(instance, t.id));
          expect(response.status).toBe(200);
          return response.json();
        };
        try {
          const live = await detail();
          expect(live.phase).toEqual(phase);
          expect(live.readiness.state).toBe("insufficient");
          expect(live.readiness.attachments).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                repo: a.name,
                state: "insufficient",
                result: expect.objectContaining({
                  ready: false,
                  missing: [expect.stringContaining("comments")],
                }),
              }),
              ...[b, c].map((r) =>
                expect.objectContaining({
                  repo: r.name,
                  result: expect.objectContaining({ ready: true, missing: [] }),
                }),
              ),
            ]),
          );
          refusal(t.phase("checkpoint", "--summary", "Fixture acceptance"), /comments|review/i);
          expect(record(t, a, "comments")).toBe(current);
          expect(ready(f, t, true)).toEqual([]);
          t.checkpoint();
          expect(t.phaseJson("status").current.status).toBe("CHECKPOINTED");
          expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
          // The first read after closing may return the previous snapshot while it refreshes.
          const deadline = performance.now() + 8_000;
          let closed = await detail();
          while (closed.freshness?.stale && performance.now() < deadline) {
            await Bun.sleep(25);
            closed = await detail();
          }
          expect(closed.freshness?.stale).toBe(false);
          expect(closed.freshness.refreshing).toBe(false);
          expect(Number.isFinite(Date.parse(closed.freshness.refreshed_at))).toBe(true);
          expect(closed.readiness.state).toBe("pass");
          expect(closed.readiness.attachments).toEqual(
            expect.arrayContaining(
              repos.map((r) => expect.objectContaining({ repo: r.name, state: "pass" })),
            ),
          );
          expect(JSON.parse(f.s.read(`.workbench/audit/${t.id}/summary.json`))).toBeDefined();
        } finally {
          await server.stop(true);
        }
      },
      [...roles],
      true,
    );
  },
  timeout,
);

test(
  "T03 sibling unresolved findings survive local amendment and archived repairs retain original floor",
  () => {
    withPhaseFixture(
      (f) => {
        const { primary: a, sibling: b } = f;
        const t = f.open("sibling-finding", [a, b]);
        a.commit("first.txt");
        const b1 = b.commit("first.txt");
        t.review(a);
        const initial = spec(f, t).freeze_seq;
        const issue = success(
          t.reviewRecord(b, "quality", "--base", b.base, "--head", b1, "--status", "blocked", "--risk", "L2"),
        ).seq;
        for (const role of roles.filter((role) => role !== "quality")) record(t, b, role);
        amend(f, t, { scope: "requirement", repos: [a] });
        const next = t.freeze();
        expect(next).toBeGreaterThan(initial);
        expect(t.plan(b).blockers.join("\n")).toContain(`#${issue}`);
        for (const role of roles) expect(record(t, a, role)).toBe(next);
        const b2 = b.commit("second.txt");
        for (const role of roles.filter((role) => role !== "quality")) record(t, b, role, b1);
        expect(record(t, b, "quality")).toBe(initial);
        expect(record(t, a, "quality", a.base, "--summary", `Checked #${issue}`)).toBe(next);
        expect(t.plan(b).blockers.join("\n")).toContain(`#${issue}`);
        success(t.verify(a));
        success(t.verify(b));
        expect(ready(f, t, false).join("\n")).toContain(`#${issue}`);
        expect(record(t, b, "quality", b.base, "--summary", `Reproduced and repaired #${issue}`)).toBe(
          initial,
        );
        expect(t.plan(b).blockers).toEqual([]);
        expect(ready(f, t, true)).toEqual([]);
        expect(f.ledger("close", t.id).task.status).toBe("CLOSED");
        expect(JSON.parse(f.s.read(`.workbench/audit/${t.id}/summary.json`))).toBeDefined();
        const ledger = new Ledger(f.s.work);
        try {
          const evidence = captureEvidence(ledger, t.id, f.s.env.FORGE_SESSION_ID);
          const results = [...evidence.reviews, ...evidence.receipts].map((result) => ({
            ...result,
            end: Date.parse(result.event.ts),
          }));
          const closed = evidence.events.find((event) => event.event_type === "TASK_CLOSED")!;
          const freezes = new Set([initial, next]);
          const frozen = Date.parse(evidence.events.find((event) => event.seq === initial)!.ts);
          const repair = results.find(
            (result) =>
              result.event.repo === b.name &&
              result.summary?.includes(`#${issue}`) &&
              result.status === "pass",
          )!;
          expect(repair.event.sha).toBe(b2);
          expect(repair.meta.review_floor_seq).toBe(initial);
          const bindings = evidence.reviewBindings;
          expect(bindings.has(initial)).toBe(true);
          expect(bindings.has(next)).toBe(true);
          expect(deliveryStart(results, closed, frozen, freezes, next, "local", bindings)).toBeDefined();
          expect(
            deliveryStart(
              results.filter((result) => result !== repair),
              closed,
              frozen,
              freezes,
              next,
              "local",
              bindings,
            ),
          ).toBeUndefined();
          expect(
            deliveryStart(
              results.map((result) =>
                result === repair ? { ...result, event: { ...result.event, repo: a.name } } : result,
              ),
              closed,
              frozen,
              freezes,
              next,
              "local",
              bindings,
            ),
          ).toBeUndefined();
          // Equal, but forged, watermarks on both receipts must fail the historical issuance binding.
          expect(
            deliveryStart(
              results.map((result) =>
                result === repair || result.event.seq === issue
                  ? { ...result, meta: { ...result.meta, review_floor_seq: 0 } }
                  : result,
              ),
              closed,
              frozen,
              freezes,
              next,
              "local",
              bindings,
            ),
          ).toBeUndefined();
          expectArchivedRepairClassification(evidence, repair.event.seq, issue);
        } finally {
          ledger.closeDb();
        }
      },
      [...roles],
    );
  },
  timeout,
);

/** Give actual persisted events distinct execution windows while preserving their sequence, bindings and close gate. */
function expectArchivedRepairClassification(evidence: Evidence, repairSeq: number, issueSeq: number) {
  const closed = evidence.events.find((event) => event.event_type === "TASK_CLOSED")!;
  const closeTime = Date.parse(closed.ts);
  const recorded = (seq: number) => closeTime - (closed.seq - seq) * 1_000;
  const eventTime = (event: StageResult["event"]) => ({
    ...event,
    ts: new Date(recorded(event.seq)).toISOString(),
  });
  const timed = <T extends StageResult>(result: T): T => ({
    ...result,
    event: eventTime(result.event),
    meta: {
      ...result.meta,
      started_at: recorded(result.event.seq) - 200,
      completed_at: recorded(result.event.seq) - 100,
      ended_at: recorded(result.event.seq) - 100,
    },
  });
  const fixture = {
    ...evidence,
    events: evidence.events.map(eventTime),
    reviews: evidence.reviews.map(timed),
    receipts: evidence.receipts.map(timed),
    manual: evidence.manual.map(timed),
  };
  const classify = (reviews: Evidence["reviews"], from: number, to: number) =>
    stageClassifier({ ...fixture, reviews }, [], {}, closeTime)(to, from, "main");
  const probe = closeTime - 50;
  expect(classify(fixture.reviews, probe - 10, probe)).toBe("ship");
  expect(classify(fixture.reviews, recorded(issueSeq) - 180, recorded(issueSeq) - 120)).toBe("review");
  const repair = fixture.reviews.find((result) => result.event.seq === repairSeq)!;
  for (const invalid of [
    { ...repair, summary: "Repair without an issue reference" },
    {
      ...repair,
      event: {
        ...repair.event,
        repo: fixture.reviews.find((r) => r.event.repo !== repair.event.repo)!.event.repo,
      },
    },
    { ...repair, meta: { ...repair.meta, review_floor_seq: -1 } },
  ]) {
    const reviews = fixture.reviews.map((result) => (result === repair ? invalid : result));
    expect(classify(reviews, probe - 10, probe)).toBe("unclassified");
  }
}
