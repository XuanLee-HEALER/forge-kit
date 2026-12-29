import { expect } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { captureEvidence } from "../../src/ledger/archive-facts/summary-evidence";
import type { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { row } from "./audit-cli";
import { complete, context, event, input } from "./audit-request-fixture";
import { reviewSession } from "./review-session";

// The release fixture records review sessions without rollout data. Keep that
// history and add a real capture for each anchor to exercise a complete batch.
export function rolloutForRelease(root: string, ledger: Ledger, id: string) {
  const directory = join(root, ".codex", "sessions");
  mkdirSync(directory, { recursive: true });
  const main = reviewSession(id + "-delivery");
  const observedAt = new Date().toISOString();
  appendEventInTx(ledger.db, {
    task_id: id,
    event_type: "DECISION_RECORDED",
    session_id: main,
    actor: "fixture",
    payload: { key: "fixture", summary: "Delivery capture" },
  });
  const turn = "delivery";
  const capture = (session: string, needsEnd: boolean, role?: string) => {
    const file = join(directory, "rollout-" + session + ".jsonl");
    const rows = [
      row(0, "session_meta", {
        id: session,
        timestamp: observedAt,
        agent_role: role,
        parent_thread_id: session === main ? undefined : main,
        source: "cli",
      }),
      row(0, "event_msg", { type: "task_started", turn_id: turn }),
      context(0, turn),
      event(0, turn, input(13), undefined, session + "-request"),
      ...(needsEnd ? [] : [{ ...complete(0, turn, 0), payload: { type: "task_complete", turn_id: turn } }]),
    ];
    writeFileSync(
      file,
      rows.map((record) => JSON.stringify({ ...record, timestamp: observedAt })).join("\n") + "\n",
    );
    return file;
  };
  const { anchors, roles } = captureEvidence(ledger, id);
  for (const session of anchors) {
    if (session !== main) capture(session, false, roles[session] ?? "executor");
  }
  const file = capture(main, true);
  const current = () =>
    JSON.parse(readFileSync(join(root, ".workbench", "audit", id, "summary.json"), "utf8"));
  return {
    session: main,
    partial() {
      expect(current()).toMatchObject({
        archive_status: "partial",
        warnings: expect.arrayContaining(["Turn boundaries are incomplete"]),
      });
    },
    complete() {
      appendFileSync(
        file,
        JSON.stringify({
          type: "event_msg",
          timestamp: new Date().toISOString(),
          payload: { type: "task_complete", turn_id: turn },
        }) + "\n",
      );
    },
    sealed() {
      const report = current();
      expect(report.archive_status, report.warnings.join("\n")).toBe("complete");
      expect(report.warnings).toEqual([]);
    },
  };
}
