import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { readiness, ready, showsWaiver } from "../helpers/evidence-fixture";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";
import {
  fixture,
  create,
  listed,
  approve,
  targeted,
  full,
  blocked,
  protocol,
  timeout,
} from "../helpers/verification-waiver";

const bundle = sandbox();
let candidate: string;
let v073: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
  v073 = join(historicalKit(bundle, "0.7.3"), "bin/forge");
}, 60_000);
afterAll(() => bundle.cleanup());

for (const mode of ["pass", "launch", "signal"] as const) {
  test(
    `W1 v0.7.3 stage ${mode} behavior remains compatible`,
    () => {
      function observe(cli: string) {
        let outcome: unknown;
        withLifecycle(cli, (f) => {
          const control = fixture(f);
          const runner = join(f.s.bin, "unlaunchable-stage");
          if (mode === "launch") {
            writeFileSync(runner, "#!/nonexistent/fixture-interpreter\n", { mode: 0o755 });
            control.configure({ command: [runner] });
          }
          const task = f.open(f.initRepo("service"), "non-comparable-termination", "push");
          task.review();
          targeted(task);
          control.output(mode === "signal" ? protocol(["alpha"]) : "fixture passed\n", 0, mode === "signal");
          const result = task.verify();
          const recorded = task.evidence().at(-1)!.receipt;
          const failure = recorded.meta.stages.find((stage: { stage: string }) => stage.stage === "baseline");
          expect(recorded.status).toBe(mode === "pass" ? "pass" : "fail");
          const startupFailure = mode === "launch" && cli === candidate;
          if (startupFailure) {
            expect(result.code).toBe(1);
            expect(result.out).toBe("");
            expect(result.err).toMatch(/stage baseline.*exit 1/s);
            expect(result.err).toMatch(/ENOENT|spawn|启动/i);
            expect(recorded.meta).toMatchObject({
              mode: "all",
              startup_failure: true,
              failed_phase: "stage baseline",
              selected_stages: ["compile", "baseline", "integration"],
            });
            expect(recorded.meta.output_excerpt).toMatch(/ENOENT|spawn|启动/i);
            expect(typeof recorded.meta.log_path).toBe("string");
            expect(recorded.meta.blocked_stages ?? []).toEqual([]);
          } else if (mode === "launch") expect(failure.output_excerpt).toMatch(/ENOENT|spawn|启动/i);
          if (mode === "signal") expect(failure.output_excerpt).toMatch(/SIGTERM/);
          const creation = create(f, task);
          expect(creation.code).toBe(1);
          expect(creation.err).toMatch(/no executed failed|failure|失败/i);
          expect(listed(f, task)).toEqual([]);
          const retried = task.verify();
          const readinessResult = readiness(f, task);
          expect(readinessResult.ready).toBe(mode === "pass");
          const normalize = (value: string) => value.replaceAll(f.s.root, "<fixture>");
          outcome = {
            verifyExit: result.code,
            retryExit: retried.code,
            creationExit: creation.code,
            results: (startupFailure ? recorded.meta.stages : JSON.parse(result.out).results).map(
              ({
                stage,
                exit_code,
                waiver_id,
              }: {
                stage: string;
                exit_code: number;
                waiver_id?: string;
              }) => ({ stage, exit_code, waiver_id }),
            ),
            excerpt: normalize(
              (startupFailure ? recorded.meta.output_excerpt : failure.output_excerpt) ?? "",
            ),
            status: recorded.status,
            ready: readinessResult.ready,
          };
        });
        return outcome;
      }
      const historical = observe(v073);
      const current = observe(candidate);
      const compile = { stage: "compile", exit_code: 0, waiver_id: undefined };
      const baseline = { stage: "baseline", exit_code: 1, waiver_id: undefined };
      if (mode === "launch") {
        const failed = {
          verifyExit: 1,
          retryExit: 1,
          creationExit: 1,
          status: "fail",
          ready: false,
          excerpt: expect.stringMatching(/ENOENT|spawn|启动/i),
        };
        expect(historical).toEqual({ ...failed, results: [compile, baseline] });
        expect(current).toEqual({ ...failed, results: [compile] });
      } else if (mode === "signal") {
        expect(historical).toEqual({
          verifyExit: 1,
          retryExit: 1,
          creationExit: 1,
          status: "fail",
          ready: false,
          excerpt: expect.stringMatching(/SIGTERM/),
          results: [compile, baseline],
        });
        // Default verification now continues to independent stages after a recorded signal failure.
        expect(current).toEqual({
          ...(historical as object),
          results: [compile, baseline, { stage: "integration", exit_code: 0, waiver_id: undefined }],
        });
      } else expect(current).toEqual(historical);
    },
    timeout,
  );
}

for (const source of ["v0.7.3", "current"] as const) {
  for (const shift of ["head", "freeze"] as const) {
    test(
      `F10/W4 ${source} strict binding cannot cross ${shift} changes despite current test evidence`,
      () =>
        withLifecycle(source === "v0.7.3" ? v073 : candidate, (f) => {
          const control = fixture(f);
          const task = f.open(f.initRepo("service"), "strict-stage-waiver", "push");
          task.review();
          targeted(task);
          control.output(source === "current" ? "ERROR: Invalid fixture contract\n" : "");
          if (source === "current") {
            refusal(create(f, task), /no executed failed|失败/i);
            expect(listed(f, task)).toEqual([]);
          }
          expect(full(task).failure_fingerprint).toBeUndefined();
          const creation = create(f, task);
          const legacy = success(creation);
          expect(legacy).toMatchObject({ status: "PENDING", stage_id: "baseline" });
          expect(legacy.failure_fingerprint).toBeUndefined();
          if (source === "current") expect(creation.err).toContain("forge instance contract failure_parser");
          const revoked = legacy.waiver_id;
          f.approve(revoked);
          f.ledger("waiver", "revoke", revoked);
          const valid = approve(f, task);
          const rows = listed(f, task);
          expect(rows).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                waiver_id: revoked,
                status: "REVOKED",
                approval_seq: expect.any(Number),
              }),
              expect.objectContaining({
                waiver_id: valid,
                status: "APPROVED",
                approval_seq: expect.any(Number),
              }),
            ]),
          );
          full(task, { waiver: valid });
          showsWaiver(ready(f, task), valid, "baseline");

          let currentWaiver = valid;
          if (source === "v0.7.3") {
            const compatible = success(task.verify());
            expect(compatible).toMatchObject({ ok: true, head: task.repo.head() });
            const latestVerification = () =>
              task
                .evidence()
                .filter((event) => event.receipt.kind === "verify")
                .at(-1)!;
            const historical = latestVerification().receipt;
            const historicalPolicy = historical.meta.policy_sha256;
            expect(historicalPolicy).toMatch(/^[a-f0-9]{64}$/);
            expect(historical).toMatchObject({
              status: "pass",
              meta: {
                stages: expect.arrayContaining([
                  expect.objectContaining({ stage: "baseline", exit_code: 19, waiver_id: valid }),
                ]),
              },
            });
            showsWaiver(ready(f, task), valid, "baseline");
            const pending = success(create(f, task));
            expect(pending).toMatchObject({ status: "PENDING", policy_sha256: historicalPolicy });
            const historicalRows = listed(f, task);
            const historicalEvents = task.events();

            f.s.ok([candidate, "sync", f.s.work]);
            expect(listed(f, task)).toEqual(historicalRows);
            expect(task.events()).toEqual(historicalEvents);
            expect(f.ledger("verify", "--task", task.id, "--json").ok).toBe(true);
            blocked(f, task, task.repo, valid);
            refusal(create(f, task), /No executed failed full verification stage matches/);
            expect(task.events()).toEqual(historicalEvents);

            expect(full(task).failure_fingerprint).toBeUndefined();
            const failure = latestVerification();
            const currentPolicy = failure.receipt.meta.policy_sha256;
            expect(currentPolicy).toMatch(/^[a-f0-9]{64}$/);
            expect(currentPolicy).not.toBe(historicalPolicy);
            const beforeApproval = task.events();
            const rejected = f.approve(pending.waiver_id);
            expect(rejected.map((hook) => hook.text).join("\n")).toContain(
              `Baseline waiver verification policy changed: recorded=${historicalPolicy} current=${currentPolicy}`,
            );
            expect(listed(f, task)).toEqual(historicalRows);
            expect(task.events()).toEqual(beforeApproval);

            currentWaiver = approve(f, task);
            expect(historicalRows.map((row) => row.waiver_id)).not.toContain(currentWaiver);
            expect(listed(f, task)).toContainEqual(
              expect.objectContaining({
                waiver_id: currentWaiver,
                policy_sha256: currentPolicy,
                failure_seq: failure.seq,
              }),
            );
            full(task, { waiver: currentWaiver });
            showsWaiver(ready(f, task), currentWaiver, "baseline");
            expect(listed(f, task)).toEqual(expect.arrayContaining(historicalRows));
            expect(task.events().slice(0, historicalEvents.length)).toEqual(historicalEvents);
            expect(f.ledger("verify", "--task", task.id, "--json").ok).toBe(true);
          }

          const rowsBeforeShift = listed(f, task);
          const head = task.repo.head();
          const freeze = task.status().spec.freeze_seq;
          if (shift === "head") f.bump(task.repo);
          else task.amend();
          expect(task.repo.head() === head).toBe(shift === "freeze");
          expect(task.status().spec.freeze_seq === freeze).toBe(shift === "head");
          task.review();
          targeted(task);
          full(task);
          const result = blocked(f, task, task.repo, currentWaiver);
          expect(JSON.stringify(result)).not.toContain(valid);
          expect(listed(f, task)).toEqual(rowsBeforeShift);
        }),
      timeout,
    );
  }
}
