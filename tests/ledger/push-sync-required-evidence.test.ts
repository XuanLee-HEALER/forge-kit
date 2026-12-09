import { expect, test } from "bun:test";
import { parseDocument } from "yaml";
import { binding, branch, ref, repo, task, withPushFixture } from "./push-fixture";

test("push-sync delivery receipts and configured manual push evidence satisfy separate gates", () => {
  withPushFixture((f) => {
    const configFile = ".workbench/workbench.yaml";
    const config = parseDocument(f.s.read(configFile));
    config.setIn(["extensions", "verification", "required_evidence"], ["push"]);
    f.s.privateFile(configFile, config.toString());

    const head = f.advance();
    f.open(head);
    f.frozen();
    f.gates(head, false);
    f.git("push", "origin", branch);

    const record = (status: "pass" | "fail") => {
      const receipt = f.ledger(
        "record",
        task,
        ...binding,
        "--sha",
        head,
        "--kind",
        "push",
        "--status",
        status,
        "--summary",
        "Observed fixture environment",
      );
      expect(JSON.parse(receipt.payload_json)).toMatchObject({ kind: "push", source: "manual", status });
      return receipt.seq;
    };
    const requiredRow = { repo, branch, head, kind: "push" };
    const expectManualReadiness = (status: "pass" | "fail", seq: number) => {
      const result = f.readiness();
      expect(result.code, result.out + result.err).toBe(status === "pass" ? 0 : 1);
      expect(JSON.parse(result.out)).toMatchObject({
        ready: status === "pass",
        required_evidence: [{ ...requiredRow, status, receipt_status: status, receipt_seq: seq }],
      });
    };

    expectManualReadiness("pass", record("pass"));
    f.rejectClose(/requires recorded push delivery evidence/i);
    const failed = record("fail");
    expectManualReadiness("fail", failed);

    const delivery = f.ledger("push-sync", task, "--repo", repo);
    expect(delivery).toMatchObject({
      kind: "push",
      source: "tool",
      status: "pass",
      meta: { remote: "origin", remote_ref: ref(branch), remote_oid: head, pushed_head: head },
    });
    expectManualReadiness("fail", failed);
    f.rejectClose(/required evidence "push" failed/i);

    expectManualReadiness("pass", record("pass"));
    f.closeAndVerify();
  });
}, 30_000);
