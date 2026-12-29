import { expect, test } from "bun:test";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { row, timestamp, withAudit, type auditFixture } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { reviewSession } from "../helpers/review-session";

type Audit = ReturnType<typeof auditFixture>;
type Probe = [at: number, stage: string, role?: string];
type Step = [at: number, type: EventRecord["event_type"], payload?: Record<string, unknown>];

function evidence(
  at: number,
  kind: string,
  status: string,
  bounds: Record<string, unknown> = {},
  source = kind === "manual" ? "manual" : kind === "review" ? "subagent" : "tool",
): Step {
  const meta = kind === "review" ? { report_status: status, report_sha256: "fixture", ...bounds } : bounds;
  return [at, "EVIDENCE_CAPTURED", { kind, status, source, meta }];
}

const timing = (start: number, end: number) => ({
  started_at: timestamp(start),
  ended_at: timestamp(end),
});

function expectStages(f: Audit, id: string, steps: Step[], probes: Probe[], approval = false) {
  const main = reviewSession(id);
  f.json(
    "open",
    "--id",
    id,
    "--title",
    id,
    "--session-id",
    main,
    "--endpoint",
    "local",
    "--depth",
    "targeted",
  );
  const records = new Map<string, ReturnType<typeof row>[]>([["main", []]]);
  const byStage: Record<string, number> = {};
  const byRole: Record<string, number> = {};
  const expected = probes.map(([at, stage, role = "main"], index) => {
    const turn = id + "-" + index;
    const usage = input(index + 13);
    byStage[stage] = (byStage[stage] ?? 0) + usage.total_tokens;
    byRole[role] = (byRole[role] ?? 0) + usage.total_tokens;
    const entries = records.get(role) ?? [];
    entries.push(
      row(at, "event_msg", { type: "task_started", turn_id: turn }),
      context(at + 1, turn),
      event(at + 2, turn, usage, undefined, turn + "-request"),
      complete(at + 3, turn, at),
    );
    records.set(role, entries);
    return expect.objectContaining({
      session_id: role === "main" ? main : reviewSession(id + "-" + role),
      role,
      stage,
      usage: expect.objectContaining(usage),
    });
  });
  for (const [role, rows] of records) {
    if (role === "main") f.put(main, rows);
    else f.put(reviewSession(id + "-" + role), rows, { parent: main, role });
  }
  f.db((db) => {
    db.query("UPDATE tasks SET created_at = ? WHERE task_id = ?").run(timestamp(0), id);
    const append = ([at, event_type, payload = {}]: Step) =>
      appendEventInTx(db, { task_id: id, ts: timestamp(at), event_type, payload, actor: "fixture" });
    append([0, "TASK_REOPENED"]);
    for (const step of steps) append(step);
    if (approval) {
      db.query(`INSERT INTO runbooks
          (runbook_id, task_id, title, status, actions_json, actions_hash, created_at, approved_at, completed_at)
          VALUES ('approval-fixture', ?, 'Delivery approval', 'COMPLETED', '[]', 'fixture', ?, ?, ?)`).run(
        id,
        timestamp(52),
        timestamp(55),
        timestamp(70),
      );
    }
  });

  f.json("archive", id);
  const summary = f.summary(id);
  expect(
    summary.usage_entries.filter(
      (entry: { usage: { total_tokens: number } }) => entry.usage.total_tokens > 0,
    ),
  ).toEqual(expect.arrayContaining(expected));
  for (const [stage, total_tokens] of Object.entries(byStage))
    expect(summary.by_stage[stage]).toMatchObject({ total_tokens });
  for (const [role, total_tokens] of Object.entries(byRole))
    expect(summary.by_role[role]).toMatchObject({ total_tokens });
  expect(summary.usage.total_tokens).toBe(probes.reduce((sum, _, index) => sum + index + 13, 0));
  expect(f.json("cost", id, "--json")).toMatchObject({ by_stage: summary.by_stage, usage: summary.usage });
}

test(
  "A02 blocked, incomplete, and failed rounds reopen implementation until the next real window",
  () =>
    withAudit((f) => {
      expectStages(
        f,
        "multi-round",
        [
          [10, "SPEC_FROZEN"],
          evidence(35, "review", "blocked", timing(25, 35)),
          evidence(60, "review", "incomplete", timing(50, 60)),
          evidence(85, "verify", "fail", timing(75, 85)),
          evidence(110, "verify", "pass", timing(100, 110)),
          evidence(135, "verify", "fail", timing(125, 135)),
          [150, "SPEC_AMENDED"],
          [175, "SPEC_FROZEN"],
        ],
        [
          [4, "grill"],
          [15, "impl"],
          [28, "review"],
          [39, "impl"],
          [43, "impl", "executor"],
          [53, "review"],
          [65, "impl", "scanner"],
          [78, "verify"],
          [90, "impl", "analyst"],
          [103, "verify"],
          [115, "impl"],
          [140, "impl"],
          [160, "grill"],
          [185, "impl"],
        ],
      );
    }),
  30_000,
);

test(
  "A03 manual timing uses explicit bounds and then the last completed window",
  () =>
    withAudit((f) => {
      for (const withDuration of [false, true]) {
        expectStages(
          f,
          withDuration ? "manual-duration" : "manual-bounds",
          [
            [10, "SPEC_FROZEN"],
            evidence(35, "verify", "fail", timing(25, 35)),
            evidence(
              65,
              "manual",
              "fail",
              withDuration ? { started_at: timestamp(50), duration_ms: 10_000 } : timing(50, 60),
            ),
            evidence(95, "manual", "pass"),
          ],
          [
            [15, "impl"],
            [28, "verify"],
            [40, "impl"],
            [54, "verify"],
            [68, "verify"],
            [90, "verify"],
            [100, "unclassified"],
          ],
        );
      }
      expectStages(
        f,
        "manual-after-review",
        [[10, "SPEC_FROZEN"], evidence(40, "review", "pass", timing(25, 35)), evidence(65, "manual", "pass")],
        [
          [15, "impl"],
          [28, "review"],
          [40, "verify"],
          [60, "verify"],
          [70, "unclassified"],
        ],
      );
      expectStages(
        f,
        "manual-after-verify",
        [[10, "SPEC_FROZEN"], evidence(40, "verify", "fail", timing(25, 35)), evidence(65, "manual", "pass")],
        [
          [15, "impl"],
          [40, "verify"],
          [60, "verify"],
          [70, "unclassified"],
        ],
      );
      expectStages(
        f,
        "manual-after-freeze",
        [[10, "SPEC_FROZEN"], evidence(40, "manual", "pass")],
        [
          [4, "grill"],
          [15, "verify"],
          [35, "verify"],
          [45, "unclassified"],
        ],
      );
    }),
  30_000,
);

test(
  "A04 unqualified and invalid manual evidence never claims a verification window",
  () =>
    withAudit((f) => {
      expectStages(
        f,
        "invalid-manual",
        [
          [10, "SPEC_FROZEN"],
          evidence(30, "verify", "fail", timing(20, 30)),
          evidence(40, "verify", "pass", timing(32, 38), "manual"),
          evidence(50, "manual", "pass", timing(42, 48), "tool"),
          evidence(60, "manual", "pending", timing(52, 58)),
          evidence(70, "manual", "pass", timing(68, 62)),
          evidence(80, "manual", "pass", timing(-10, 78)),
          evidence(90, "manual", "pass", timing(82, 98)),
        ],
        [
          [34, "impl"],
          [44, "impl"],
          [54, "impl"],
          [64, "impl"],
          [74, "impl"],
          [84, "impl"],
        ],
      );
      expectStages(f, "manual-without-freeze", [evidence(40, "manual", "pass")], [[20, "unclassified"]]);
      expectStages(
        f,
        "note-cannot-claim-verification",
        [
          [10, "SPEC_FROZEN"],
          evidence(35, "manual", "fail", timing(25, 35)),
          evidence(55, "note", "pass", timing(45, 55), "manual"),
          evidence(80, "manual", "pass", timing(70, 80)),
        ],
        [
          [29, "verify"],
          [49, "impl"],
          [74, "verify"],
        ],
      );
    }),
  30_000,
);

test(
  "A05 a successful last gate earns a close-only ship window",
  () =>
    withAudit((f) => {
      for (const kind of ["review", "verify", "manual"]) {
        expectStages(
          f,
          "local-after-" + kind,
          [[10, "SPEC_FROZEN"], evidence(40, kind, "pass", timing(20, 35)), [65, "TASK_CLOSED"]],
          [
            [14, "impl"],
            [24, kind === "review" ? "review" : "verify"],
            [50, "ship"],
          ],
        );
      }
      expectStages(
        f,
        "existing-handoff",
        [
          [10, "SPEC_FROZEN"],
          evidence(40, "verify", "pass", timing(20, 35)),
          [55, "HANDOFF_RECORDED"],
          [75, "TASK_CLOSED"],
        ],
        [
          [24, "verify"],
          [45, "unclassified"],
          [60, "ship"],
        ],
      );
      expectStages(
        f,
        "existing-approval",
        [[10, "SPEC_FROZEN"], evidence(40, "verify", "pass", timing(20, 35)), [75, "TASK_CLOSED"]],
        [
          [24, "verify"],
          [45, "unclassified"],
          [60, "ship"],
        ],
        true,
      );
      expectStages(
        f,
        "closed-after-failure",
        [
          [10, "SPEC_FROZEN"],
          evidence(35, "verify", "pass", timing(20, 30)),
          evidence(55, "review", "blocked", timing(40, 50)),
          [75, "TASK_CLOSED"],
        ],
        [
          [24, "verify"],
          [44, "review"],
          [60, "impl"],
        ],
      );
      expectStages(
        f,
        "closed-without-result",
        [
          [10, "SPEC_FROZEN"],
          [75, "TASK_CLOSED"],
        ],
        [[60, "impl"]],
      );
      expectStages(
        f,
        "cancelled-after-pass",
        [[10, "SPEC_FROZEN"], evidence(40, "verify", "pass", timing(20, 35)), [75, "TASK_CANCELLED"]],
        [[50, "unclassified"]],
      );
    }),
  30_000,
);

test(
  "A01 a resumed cycle inherits its freeze after handoff",
  () =>
    withAudit((f) => {
      expectStages(
        f,
        "resume-after-handoff",
        [
          [10, "SPEC_FROZEN"],
          [30, "HANDOFF_RECORDED"],
          [50, "TASK_RESUMED"],
        ],
        [
          [4, "grill"],
          [15, "impl"],
          [35, "ship"],
          [55, "impl"],
        ],
      );
    }),
  30_000,
);

test(
  "S03 successful rounds reopen implementation around a locked-test refreeze",
  () =>
    withAudit((f) => {
      expectStages(
        f,
        "successive-rounds",
        [
          [10, "SPEC_FROZEN"],
          evidence(30, "review", "pass", timing(20, 30)),
          [45, "SPEC_FROZEN"],
          evidence(80, "verify", "pass", timing(70, 80)),
          evidence(110, "review", "pass", timing(100, 110)),
          evidence(140, "verify", "pass", timing(130, 140)),
          evidence(170, "manual", "pass", timing(160, 170)),
          [200, "TASK_CLOSED"],
        ],
        [
          [24, "review", "scanner"],
          [35, "impl"],
          [50, "impl", "executor"],
          [60, "impl", "analyst"],
          [74, "verify"],
          [90, "impl", "scanner"],
          [104, "review"],
          [116, "impl", "analyst"],
          [134, "verify", "executor"],
          [149, "impl"],
          [164, "verify"],
          [184, "ship"],
        ],
      );
      expectStages(
        f,
        "refreeze-without-downstream",
        [
          [10, "SPEC_FROZEN"],
          evidence(30, "verify", "pass", timing(20, 30)),
          [45, "SPEC_FROZEN"],
          [70, "SPEC_AMENDED"],
          [90, "SPEC_FROZEN"],
          evidence(110, "verify", "pass", timing(100, 110)),
          [135, "TASK_CLOSED"],
        ],
        [
          [35, "impl", "executor"],
          [55, "impl", "scanner"],
          [75, "grill"],
          [94, "impl"],
          [104, "verify"],
          [120, "ship"],
        ],
      );
    }),
  30_000,
);
