import { expect, test } from "bun:test";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

test("H09 a first failed targeted test remains visible without counting as a pass", async () => {
  const f = httpFixture();
  try {
    const w = projectionFixture(f);
    const task_id = "targeted-first-failure";
    w.open(task_id);
    const freeze_seq = w.freeze(task_id);
    const { repo, branch, head } = w.app;
    const http = w.start();
    const before = await http.detail(task_id);
    expect(before.evidence_summary.verify).toMatchObject({ pass_count: 0, latest_failure: null });

    const summary = "First targeted test failed";
    w.ledger.recordEvidence({
      task_id,
      repo,
      branch,
      sha: head,
      kind: "test",
      source: "tool",
      actor: "tool",
      status: "fail",
      summary,
      meta: { mode: "targeted", review_task_id: task_id, freeze_seq, exit_code: 1, termination: "" },
    });

    const after = await http.detail(task_id);
    const stage = after.stages.find((candidate) => candidate.id === "verify");
    expect(stage?.state).toBe("fail");
    expect(stage?.missing.join(" ")).toContain("latest test failed");
    const verify = after.evidence_summary.verify;
    expect(verify).toMatchObject({
      state: "none",
      reason: "failed",
      pass_count: 0,
      latest_failure: { summary: expect.stringContaining(summary), repo, branch, sha: head, freeze_seq },
    });
    expect((await http.overview()).active_tasks[0].evidence_summary.verify).toEqual(verify);
  } finally {
    await f.close();
  }
}, 30_000);
