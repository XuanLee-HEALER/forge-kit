import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { readiness } from "../helpers/evidence-fixture";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";
import { approve, create, listed, targeted } from "../helpers/verification-waiver";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

for (const targetedBeforeRequest of [false, true]) {
  test(
    `mixed verification exposes the later failure ${targetedBeforeRequest ? "after" : "before"} targeted evidence`,
    () =>
      withLifecycle(candidate, (f) => {
        f.configure({ failFast: true });
        const task = f.open(f.initRepo("service"), "mixed-waiver-failure");
        task.review();
        refusal(task.verify(), /baseline/i);
        const original = task.evidence().at(-1)!;
        expect(original.receipt).toMatchObject({
          status: "fail",
          meta: {
            stages: [
              { stage: "compile", exit_code: 0 },
              { stage: "baseline", exit_code: 19 },
            ],
          },
        });
        const baseline = approve(f, task);
        writeFileSync(f.failureFlag, "fail");

        const mixed = task.verify();
        refusal(mixed, /integration/i);
        const receipt = task.evidence().at(-1)!;
        expect(receipt.seq).toBeGreaterThan(original.seq);
        const stages = [
          {
            stage: "compile",
            exit_code: 0,
            reused: true,
            reused_from_seq: original.seq,
            reused_from_sha: original.sha,
          },
          { stage: "baseline", exit_code: 19, waiver_id: baseline },
          { stage: "integration", exit_code: 23, termination: "" },
        ];
        expect(JSON.parse(mixed.out)).toMatchObject({ ok: false, results: stages });
        expect(receipt).toMatchObject({
          sha: task.repo.head(),
          receipt: { kind: "verify", source: "tool", status: "fail", meta: { stages } },
        });
        expect(receipt.receipt.meta.stages[2]).not.toHaveProperty("reused");
        const trace = ["compile:0", "baseline:19", "baseline:19", "integration:23"];
        expect(f.trace()).toEqual(trace);

        const assertFailureReadiness = () => {
          const view = readiness(f, task);
          expect(view.ready).toBe(false);
          expect(view.missing.join("\n")).toMatch(/latest verify failed/i);
          expect(view.missing.join("\n")).not.toMatch(/Required verification stages not executed/i);
          expect(view).toHaveProperty("baseline_waiver_hint");
          task.unready(/verification|verify/i);
        };
        assertFailureReadiness();
        if (targetedBeforeRequest) {
          expect(targeted(task).seq).toBeGreaterThan(receipt.seq);
          assertFailureReadiness();
        }

        const integration = success(create(f, task, task.repo, "integration"));
        expect(integration).toMatchObject({
          status: "PENDING",
          stage_id: "integration",
          repo: task.repo.name,
          head: receipt.sha,
          freeze_seq: task.status().spec.freeze_seq,
        });
        expect(listed(f, task)).toContainEqual(
          expect.objectContaining({ waiver_id: integration.waiver_id, status: "PENDING" }),
        );
        assertFailureReadiness();
        if (!targetedBeforeRequest) {
          expect(targeted(task).seq).toBeGreaterThan(receipt.seq);
          assertFailureReadiness();
        }
        expect(f.trace()).toEqual(trace);
        expect(task.evidence().filter((event) => event.receipt.kind === "verify")).toEqual([
          original,
          receipt,
        ]);
      }),
    60_000,
  );
}
