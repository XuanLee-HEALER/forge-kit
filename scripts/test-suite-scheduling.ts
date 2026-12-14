import type { TestJob, TestPlan } from "./test-suite-plan";

/** Wait for every parallel worker before starting a serial job, including when a worker rejects. */
export async function runTestPhases(
  plan: TestPlan,
  workers: number,
  runJob: (job: TestJob) => Promise<void>,
  isInterrupted: () => boolean,
) {
  async function runPhase(jobs: readonly TestJob[], capacity: number) {
    let next = 0;
    async function worker() {
      while (next < jobs.length && !isInterrupted()) {
        await runJob(jobs[next++]);
      }
    }
    const completed = await Promise.allSettled(
      Array.from({ length: Math.min(capacity, jobs.length) }, worker),
    );
    if (isInterrupted()) return;
    for (const result of completed) {
      if (result.status === "rejected") throw result.reason;
    }
  }

  if (plan.parallel.length) await runPhase(plan.parallel, workers);
  if (plan.serial.length && !isInterrupted()) await runPhase(plan.serial, 1);
}
