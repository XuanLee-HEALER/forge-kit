import { RolloutInputChanged } from "../rollout/rollout-files";

export const incompleteTurnWarning = "Turn boundaries are incomplete";

export const auditRefreshWorkerCommand = "internal-audit-refresh";
export const auditRefreshTimeMs = 250;
export const auditRefreshCandidateLimit = 16;

type RefreshOptions = { deadline?: number; bytes?: number; candidates?: number; onError?: () => void };
export type RefreshBudget = ReturnType<typeof createRefreshBudget>;

/** Share one deadline, byte allowance and candidate set across an entire read request. */
export function createRefreshBudget(options: RefreshOptions = {}) {
  const { deadline = Date.now() + auditRefreshTimeMs, onError } = options;
  let candidates = options.candidates ?? auditRefreshCandidateLimit;
  let bytes = options.bytes ?? 32 * 1024 * 1024;
  const seen = new Set<string>();
  const checkpoint = () => {
    if (Date.now() >= deadline) throw new RolloutInputChanged();
  };
  return {
    candidate(task: string) {
      if (candidates <= 0 || bytes <= 0 || seen.has(task) || Date.now() >= deadline) return false;
      candidates--;
      seen.add(task);
      return true;
    },
    checkpoint,
    readSize(limit: number) {
      checkpoint();
      if (bytes <= 0) throw new RolloutInputChanged();
      return Math.min(bytes, limit);
    },
    consume(size: number) {
      checkpoint();
      bytes -= size;
      if (bytes < 0) throw new RolloutInputChanged();
    },
    onError,
  };
}
