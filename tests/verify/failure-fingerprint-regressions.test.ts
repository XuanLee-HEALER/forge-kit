import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { readiness, ready, showsWaiver, type Fixture, type Task } from "../helpers/evidence-fixture";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { timeout } from "../helpers/runbook-fixture";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

function withDiagnostics(run: (f: Fixture, stage: ReturnType<typeof diagnostics>) => void) {
  withLifecycle(candidate, (f) => {
    f.configure({ endpoint: "push" });
    const output = join(f.s.root, "failure-report.txt");
    const path = ".workbench/workbench.yaml";
    const config = parse(f.s.read(path));
    config.extensions.actions.baseline.argv = [
      "bun",
      "-e",
      `process.stdout.write(await Bun.file(${JSON.stringify(output)}).text()); process.exit(19);`,
    ];
    f.s.privateFile(path, stringify(config));
    const task = f.open(f.initRepo("service"), "review-diagnostics", "push");
    task.review();
    expect(success(task.targeted()).ok).toBe(true);
    run(f, diagnostics(f, task, output));
  });
}

function diagnostics(f: Fixture, task: Task, output: string) {
  function verify(log: string, waiver?: string) {
    writeFileSync(output, log);
    const result = task.verify();
    expect(result.code, result.out + result.err).toBe(waiver ? 0 : 1);
    const { ok, results } = JSON.parse(result.out);
    expect(ok).toBe(Boolean(waiver));
    const receipt = task
      .evidence()
      .filter((row) => row.receipt.kind === "verify")
      .at(-1)!;
    expect(receipt).toMatchObject({ sha: task.repo.head(), receipt: { status: waiver ? "pass" : "fail" } });
    const displayed = results.find((row: { stage: string }) => row.stage === "baseline");
    const recorded = receipt.receipt.meta.stages.find((row: { stage: string }) => row.stage === "baseline");
    for (const stage of [displayed, recorded]) {
      expect(stage.exit_code).toBe(19);
      expect(stage.waiver_id).toBe(waiver);
    }
    expect(readFileSync(recorded.log_path, "utf8")).toBe(log);
    if (waiver) showsWaiver(ready(f, task), waiver, "baseline");
    else expect(readiness(f, task).missing.join("\n")).toMatch(/verif|完整验证|baseline/i);
    return recorded;
  }
  function approve() {
    const { waiver_id: id } = f.ledger(
      "waiver",
      "create",
      "--task",
      task.id,
      "--repo",
      task.repo.name,
      "--stage",
      "baseline",
      "--sha",
      task.repo.head(),
      "--reason",
      "Accept the observed fixture failure",
    );
    f.approve(id);
    const listed = f.ledger("waiver", "list", "--task", task.id);
    expect(listed).toContainEqual(expect.objectContaining({ waiver_id: id, status: "APPROVED" }));
    return id as string;
  }
  function advance() {
    const previous = task.repo.head();
    expect(f.bump(task.repo)).not.toBe(previous);
    task.review();
    expect(success(task.targeted()).ok).toBe(true);
    expect(task.evidence().at(-1)).toMatchObject({
      sha: task.repo.head(),
      receipt: { kind: "test", status: "pass" },
    });
  }
  return { verify, approve, advance };
}

const failureReport = (...failures: string[]) => JSON.stringify({ version: 1, failures }) + "\n";

test(
  "a failure identifier retains its source identity when the report is reordered",
  () =>
    withDiagnostics((_f, stage) => {
      const a = "src/a.ts:3:7:rule-one";
      const b = "src/b.ts:5:3:rule-two";
      const original = stage.verify(failureReport(a, b));
      expect(original.failure_fingerprint?.features).toHaveLength(2);
      const approved = stage.approve();
      expect(stage.verify(failureReport(b, a), approved).failure_fingerprint).toEqual(
        original.failure_fingerprint,
      );
      stage.verify(failureReport("src/b.ts:3:7:rule-one", b));
      stage.verify(failureReport(b, a), approved);
    }),
  timeout,
);

test(
  "a truncation marker prevents a precise comparison and leaves legacy binding strict",
  () =>
    withDiagnostics((f, stage) => {
      const complete = failureReport("first-check", "second-check");
      const incomplete = failureReport("first-check", "[output truncated]");
      stage.verify(complete);
      const prior = stage.approve();
      stage.verify(complete, prior);
      expect(stage.verify(incomplete).failure_fingerprint).toBeUndefined();
      f.ledger("waiver", "revoke", prior);

      const strict = stage.approve();
      expect(strict).not.toBe(prior);
      expect(stage.verify(incomplete, strict).failure_fingerprint).toBeUndefined();
      stage.advance();
      stage.verify(incomplete);
    }),
  timeout,
);

test(
  "a stable identifier with a space-containing path remains comparable across HEAD changes",
  () =>
    withDiagnostics((_f, stage) => {
      const original = failureReport("tests/fixture suite/initial check: rejects invalid input");
      stage.verify(original);
      const prior = stage.approve();
      stage.verify(original, prior);
      stage.advance();
      stage.verify(original, prior);
      stage.verify(failureReport("tests/fixture suite/secondary check: rejects invalid input"));
    }),
  timeout,
);
