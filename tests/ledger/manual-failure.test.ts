import { expect, test } from "bun:test";
import { childSession, parentSession, withParentFixture } from "./parent-fixture";

type Fixture = Parameters<Parameters<typeof withParentFixture>[0]>[0];
const id = "manual-check";
const branch = "feature/manual";
const manualFailure = /manual.*(?:fail|failed)/i;

function candidate(f: Fixture) {
  const repo = f.repo("app");
  repo.git("branch", branch, repo.base);
  const head = repo.commit(branch, "candidate");
  const ledger = (...args: string[]) => f.ledger(parentSession, ...args);
  f.open(
    parentSession,
    id,
    "local",
    "--repo",
    repo.name,
    "--branch",
    branch,
    "--base",
    repo.base,
    "--head",
    head,
  );
  f.completeEvidence(parentSession, id, repo, branch);
  const record = (
    status: "pass" | "fail",
    overrides: { repo?: string; branch?: string; sha?: string; kind?: string } = {},
  ) =>
    ledger(
      "record",
      id,
      "--kind",
      overrides.kind ?? "manual",
      "--status",
      status,
      "--summary",
      status === "fail" ? "Fixture acceptance rejected" : "Fixture acceptance passed",
      "--repo",
      overrides.repo ?? repo.name,
      "--branch",
      overrides.branch ?? branch,
      "--sha",
      overrides.sha ?? head,
    );
  const readiness = (ready: boolean) => {
    const result = f.call(parentSession, "readiness", id, "--json");
    expect(result.code, result.out + result.err).toBe(ready ? 0 : 1);
    const report = JSON.parse(result.out);
    expect(report.ready).toBe(ready);
    return report;
  };
  const close = (...args: string[]) => ledger("close", id, "--no-archive", ...args);
  const rejectClose = (diagnostic: RegExp, ...args: string[]) =>
    f.reject(diagnostic, parentSession, "close", id, "--no-archive", ...args);
  readiness(true);
  return { repo, head, record, readiness, close, rejectClose, ledger };
}

test(
  "E1 readiness and ordinary close are blocked by current manual failure until a later pass",
  () =>
    withParentFixture((f) => {
      const { record, readiness, close, rejectClose } = candidate(f);
      record("pass");
      for (let attempt = 0; attempt < 2; attempt++) {
        record("fail");
        expect(readiness(false).missing.join("\n")).toMatch(manualFailure);
        record("pass", { kind: "note" });
        expect(readiness(false).missing.join("\n")).toMatch(manualFailure);
        rejectClose(manualFailure);
        expect(f.status(id).task.status).toBe("OPEN");
        record("pass");
        expect(readiness(true).missing).toEqual([]);
      }
      close();
      expect(f.status(id).task.status).toBe("CLOSED");
    }),
  30_000,
);

test(
  "E2 another repo, branch, SHA, kind or freeze cycle cannot cover the current manual failure",
  () =>
    withParentFixture((f) => {
      const { repo, head, record, readiness } = candidate(f);
      f.repo("other");
      record("pass");
      const oldCycle = f.status(id).spec.freeze_seq;
      f.freeze(parentSession, id);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      expect(f.status(id).spec.freeze_seq).toBeGreaterThan(oldCycle);
      record("fail");
      expect(readiness(false).missing.join("\n")).toMatch(manualFailure);
      for (const overrides of [
        { repo: "other" },
        { branch: "other-branch" },
        { sha: repo.base },
        { kind: "smoke" },
      ]) {
        record("pass", overrides);
        expect(readiness(false).missing.join("\n")).toMatch(manualFailure);
      }

      // Current evidence at the next freeze must not inherit the former cycle's failure.
      f.freeze(parentSession, id);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      expect(readiness(true).missing).toEqual([]);
      record("fail", { kind: "smoke" });
      record("fail", { sha: repo.base });
      expect(readiness(true).missing).toEqual([]);
      record("fail");
      const next = repo.commit(branch, "next");
      expect(next).not.toBe(head);
      f.recordReviewAndVerify(parentSession, id, repo, branch);
      expect(readiness(true).missing).toEqual([]);
    }),
  30_000,
);

for (const flag of ["--force", "--force-incomplete"]) {
  test(
    `E3 ${flag} preserves child gates and requires a reason for closing with a manual failure`,
    () =>
      withParentFixture((f) => {
        const { record, close, rejectClose } = candidate(f);
        const failed = record("fail");
        rejectClose(/reason/i, flag);
        rejectClose(/reason/i, flag, "--reason", "  ");
        rejectClose(manualFailure, "--reason", "Fixture reason");

        f.open(childSession, "unresolved-child", "local", "--parent", id);
        rejectClose(/unresolved child/i, flag, "--reason", "Fixture reason");
        f.ledger(childSession, "cancel", "unresolved-child", "--reason", "Fixture done");

        close(flag, "--reason", "Fixture operator accepted the failure");
        const status = f.status(id);
        expect(status.task.status).toBe("CLOSED");
        expect(status.events).toContainEqual(failed);
        expect(JSON.parse(status.events.at(-1).payload_json)).toMatchObject({
          force_incomplete: true,
          force_reason: "Fixture operator accepted the failure",
          gate_snapshot: { force_incomplete: true, force_reason: "Fixture operator accepted the failure" },
        });
      }),
    30_000,
  );
}
