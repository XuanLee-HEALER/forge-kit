import { expect, test } from "bun:test";
import type { Summary } from "../../src/ledger/archive/summary";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { row, timestamp, withAudit } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { reviewSession } from "../helpers/review-session";

test(
  "S03 delayed review registration preserves rework gaps between actual windows",
  () =>
    withAudit((f) => {
      const id = "delayed-review";
      const session = reviewSession(id);
      f.open(id, ["--session-id", session]);
      f.db((db) => {
        const base = { task_id: id, actor: "fixture" };
        appendEventInTx(db, { ...base, ts: timestamp(0), event_type: "TASK_REOPENED", payload: {} });
        appendEventInTx(db, { ...base, ts: timestamp(10), event_type: "SPEC_FROZEN", payload: {} });
        for (const [kind, start, end, recorded] of [
          ["verify", 35, 40, 41],
          ["review", 20, 30, 46],
          ["verify", 70, 80, 81],
        ] as const) {
          appendEventInTx(db, {
            ...base,
            ts: timestamp(recorded),
            event_type: "EVIDENCE_CAPTURED",
            payload: {
              kind,
              source: kind === "review" ? "subagent" : "tool",
              status: "pass",
              meta: {
                ...(kind === "review" ? { report_status: "pass", report_sha256: "fixture" } : {}),
                started_at: timestamp(start),
                ended_at: timestamp(end),
              },
            },
          });
        }
      });
      const probes = [
        [24, "review", 11],
        [32, "impl", 13],
        [37, "verify", 17],
        [49, "impl", 19],
        [74, "verify", 23],
      ] as const;
      f.put(
        session,
        probes.flatMap(([at, stage, tokens]) => {
          const turn = `${stage}-${at}`;
          return [
            row(at, "event_msg", { type: "task_started", turn_id: turn }),
            context(at, turn),
            event(at + 1, turn, input(tokens), undefined, turn),
            complete(at + 1, turn, at),
          ];
        }),
      );
      f.json("archive", id);
      const summary: Summary = f.summary(id);
      expect(
        summary.usage_entries.map((entry) => [
          entry.session_id,
          entry.role,
          entry.stage,
          entry.usage.total_tokens,
        ]),
      ).toEqual(probes.map(([, stage, tokens]) => [session, "main", stage, tokens]));
      expect(summary.by_stage).toMatchObject({ review: input(11), verify: input(40), impl: input(32) });
      expect(summary.by_role).toMatchObject({ main: input(83) });
      expect(summary.usage).toMatchObject(input(83));
    }),
  30_000,
);
