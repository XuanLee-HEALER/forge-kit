import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import type { Sandbox } from "../helpers/sandbox";
import { binding, branch, ref, repo, task, withPushFixture } from "./push-fixture";

type PushFixture = Parameters<Parameters<typeof withPushFixture>[0]>[0];

function requirePushEvidence(f: PushFixture) {
  const configFile = ".workbench/workbench.yaml";
  const config = parseDocument(f.s.read(configFile));
  config.setIn(["extensions", "verification", "required_evidence"], ["push"]);
  f.s.privateFile(configFile, config.toString());
}

function recordPushEvidence(f: PushFixture, head: string, status: "pass" | "fail") {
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
}

test("push-sync delivery receipts and configured manual push evidence satisfy separate gates", () => {
  withPushFixture((f) => {
    requirePushEvidence(f);

    const head = f.advance();
    f.open(head);
    f.frozen();
    f.gates(head, false);
    f.git("push", "origin", branch);

    const requiredRow = { repo, branch, head, kind: "push" };
    const expectManualReadiness = (status: "pass" | "fail", seq: number) => {
      const result = f.readiness();
      expect(result.code, result.out + result.err).toBe(status === "pass" ? 0 : 1);
      expect(JSON.parse(result.out)).toMatchObject({
        ready: status === "pass",
        required_evidence: [{ ...requiredRow, status, receipt_status: status, receipt_seq: seq }],
      });
    };

    expectManualReadiness("pass", recordPushEvidence(f, head, "pass"));
    f.rejectClose(/requires recorded push delivery evidence/i);
    const failed = recordPushEvidence(f, head, "fail");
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

    expectManualReadiness("pass", recordPushEvidence(f, head, "pass"));
    f.closeAndVerify();
  });
}, 30_000);

/** Fail the first Git ref validation and let later checks use real Git. */
function interruptRefCheck(s: Sandbox) {
  const git = Bun.which("git", { PATH: s.env.PATH });
  if (!git) throw new Error("Missing fixture Git executable");
  const failure = join(s.root, "ref-check-interrupted");
  s.env.FORGE_FIXTURE_GIT = git;
  s.env.FORGE_FIXTURE_REF_CHECK_FAILURE = failure;
  writeFileSync(
    join(s.bin, "git"),
    `#!/bin/sh
for arg do
  if [ "$arg" = check-ref-format ] && [ ! -e "$FORGE_FIXTURE_REF_CHECK_FAILURE" ]; then
    : > "$FORGE_FIXTURE_REF_CHECK_FAILURE"
    printf '%s\\n' 'fixture ref validation interrupted' >&2
    exit 128
  fi
done
exec "$FORGE_FIXTURE_GIT" "$@"
`,
    { mode: 0o755 },
  );
  const validate = () => s.run(["git", "check-ref-format", ref(branch)]);
  expect(validate()).toMatchObject({ code: 128, err: "fixture ref validation interrupted\n" });
  expect(validate().code).toBe(0);
  rmSync(failure);
  return failure;
}

test.each(["missing", "fail"] as const)(
  "configured push evidence stays %s when Git ref validation is interrupted",
  (status) => {
    withPushFixture((f) => {
      requirePushEvidence(f);
      const head = f.advance();
      f.open(head);
      f.frozen();
      f.gates(head, false);
      f.git("push", "origin", branch);
      const recorded =
        status === "fail" ? { receipt_status: status, receipt_seq: recordPushEvidence(f, head, status) } : {};
      expect(f.ledger("push-sync", task, "--repo", repo)).toMatchObject({
        kind: "push",
        source: "tool",
        status: "pass",
      });

      const interrupted = interruptRefCheck(f.s);
      const result = f.readiness();
      expect(result.code, result.out + result.err).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({
        ready: false,
        required_evidence: [{ repo, branch, head, kind: "push", status, ...recorded }],
      });
      expect(existsSync(interrupted)).toBe(false);

      const gap =
        status === "missing" ? /missing required evidence "push"/i : /required evidence "push" failed/i;
      f.rejectClose(gap);
    });
  },
  30_000,
);
