import { expect, test } from "bun:test";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");

test("reviews projects the historical tool model and effort without changing the receipt", () => {
  const receipt = {
    task_id: "task",
    repo: "service",
    branch: "feature",
    sha: f.head,
    kind: "review" as const,
    status: "pass" as const,
    source: "tool" as const,
    actor: "tool",
    summary: "Historical quality review",
  };
  const meta = { role: "quality", base: f.head, head: f.head, report_status: "pass" };
  const recordedModel = { model: "historical-model", effort: "high" };
  // The 0.5.4 tool stored its resolved tier as meta.model.
  const known = f.ledger.recordEvidence({ ...receipt, meta: { ...meta, model: recordedModel } });
  const unknown = f.ledger.recordEvidence({ ...receipt, meta });
  const previous = f.ledger.getTaskEvents("task");
  const result = f.cli("ledger", ["reviews", "task"]);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const rows = JSON.parse(result.stdout.toString());
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ seq: known.seq, source: "tool", role: "quality", ...recordedModel });
  expect(rows[1]).toMatchObject({ seq: unknown.seq, source: "tool", role: "quality" });
  expect(rows[1].model ?? null).toBeNull();
  expect(rows[1].effort ?? null).toBeNull();
  expect(f.ledger.getTaskEvents("task")).toEqual(previous);
});
