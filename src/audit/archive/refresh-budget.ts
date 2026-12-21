export const incompleteTurnWarning = "Turn boundaries are incomplete";

export const auditRefreshWorkerCommand = "internal-audit-refresh";
export const auditRefreshTimeMs = 250;
export const auditRefreshCandidateLimit = 16;
export const auditRefreshBytes = 32 * 1024 * 1024;
export const auditRefreshLargeBytes = 256 * 1024 * 1024;
export const auditRefreshBackgroundMs = 15_000;
export const auditRefreshHandoffMs = 35;

/** A short refresh can hand off budget exhaustion while leaving input failures alone. */
export class RefreshBudgetExceeded extends Error {}

type RefreshOptions = {
  deadline?: number;
  bytes?: number;
  candidates?: number;
  onError?: () => void;
};
export type RefreshBudget = ReturnType<typeof createRefreshBudget>;

/** Share one deadline, byte allowance and candidate set across an entire read request. */
export function createRefreshBudget(options: RefreshOptions = {}) {
  const { deadline = Date.now() + auditRefreshTimeMs, onError } = options;
  let candidates = options.candidates ?? auditRefreshCandidateLimit;
  let bytes = options.bytes ?? auditRefreshBytes;
  const seen = new Set<string>();
  const checkpoint = () => {
    if (Date.now() >= deadline) throw new RefreshBudgetExceeded();
  };
  const estimate = (size: number) => {
    checkpoint();
    if (size > bytes) throw new RefreshBudgetExceeded();
  };
  const canConsider = (task: string) => candidates > 0 && !seen.has(task);
  return {
    canConsider,
    candidate(task: string) {
      if (!canConsider(task)) return false;
      candidates--;
      seen.add(task);
      return true;
    },
    checkpoint,
    estimate,
    readSize(limit: number) {
      estimate(1);
      return Math.min(bytes, limit);
    },
    consume(size: number) {
      estimate(size);
      bytes -= size;
    },
    onError,
  };
}
