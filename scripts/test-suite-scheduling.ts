import type { TestJob, TestPlan } from "./test-suite-plan";

/** Choose the existing default or a load-limited default unless workers are explicitly configured. */
export function testWorkerCount(parallelism: number, load: number, override = ""): number {
  if (/^\d+$/.test(override) && Number(override) > 0) return Math.min(32, Number(override));
  const normal = Math.min(8, parallelism);
  return load >= parallelism ? Math.min(normal, Math.max(2, Math.floor(parallelism / 3))) : normal;
}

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
