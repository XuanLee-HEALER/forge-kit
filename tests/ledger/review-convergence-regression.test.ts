import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { reviewSession } from "../helpers/review-session";
import { parentSession, withParentFixture } from "./parent-fixture";

test("convergence counts legacy native blocked receipts without risk and ignores invalid risk", async () => {
  await withParentFixture((f) => {
    const task = "legacy-native-review";
    const branch = "feat/legacy-native-review";
    f.open(parentSession, task);
    const repo = f.repo("app");
    repo.git("switch", "-c", branch);
    const head = repo.commit(branch, "Candidate");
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
    f.freeze(parentSession, task);
    const report = f.s.privateFile(`.workbench/runs/${task}/quality.md`, "Reviewed the candidate.\n");
    const review = [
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
      "--status",
      "blocked",
      "--role",
      "quality",
      "--report",
      report,
      "--summary",
      "The candidate requires repair",
      "--session-id",
      reviewSession("fixture-reviewer"),
    ];
    const first = f.ledger(parentSession, ...review, "--risk", "L2");
    expect(first.circuit_breaker?.triggered).not.toBe(true);
    const original = (f.status(task).events as EventRecord[]).find(({ seq }) => seq === first.seq)!;
    const payload = JSON.parse(original.payload_json);
    delete payload.meta.risk;

    // Model the older writer by appending otherwise valid native receipts with their original freeze binding.
    using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
    withImmediateTx(db, () => {
      const legacy = appendEventInTx(db, { ...original, payload });
      const malformed = appendEventInTx(db, {
        ...original,
        payload: { ...payload, meta: { ...payload.meta, risk: "invalid" } },
      });
      expect(legacy.seq).toBeGreaterThan(original.seq);
      expect(malformed.seq).toBeGreaterThan(legacy.seq);
    });

    const invalid = f.call(parentSession, ...review, "--risk", "invalid");
    expect(invalid.code).not.toBe(0);
    expect(invalid.err).toMatch(/risk/i);
    const receipt = f.ledger(parentSession, ...review, "--risk", "L1");
    expect(receipt.circuit_breaker).toMatchObject({
      triggered: true,
      reason: "convergence_stalled",
      consecutive_blocked: 3,
      latest_risk: "L1",
    });
  });
}, 60_000);
