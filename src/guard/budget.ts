export const GUARD_BUDGET_MS = 7000;
export const GUARD_TIMEOUT_MESSAGE = "安全守卫检查超时，已拒绝执行。";
export const GUARD_DEADLINE_ENV = "FORGE_INTERNAL_GUARD_DEADLINE_MS";
export const GUARD_REPLY_MARGIN_MS = 200;

/** Start the public budget or cap an internal evaluation at its supervisor's deadline. */
export function guardDeadline(internal = false, startedAt = Date.now()): number {
  const local = startedAt + GUARD_BUDGET_MS;
  if (!internal) return local;
  const inherited = process.env[GUARD_DEADLINE_ENV];
  const deadline = inherited ? Number(inherited) : NaN;
  return Number.isSafeInteger(deadline) ? Math.min(local, deadline) : local;
}
