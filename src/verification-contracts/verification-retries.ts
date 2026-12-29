/** Capture normalized retry bounds from the independently admitted stage policy. */
export function verificationRetries(stages: ReadonlyMap<string, { value: { flaky_retries?: number } }>) {
  return new Map([...stages].map(([id, stage]) => [id, stage.value.flaky_retries ?? 0]));
}

/** Admit single executions and internally consistent retries within the stage's validated policy. */
export function validVerificationRetries(
  result: {
    stage: string;
    exit_code: number;
    termination?: string;
    attempts?: number;
    flaky_recovered?: true;
    reused?: true;
    reused_from_seq?: number;
    reused_from_sha?: string;
  },
  retries?: ReadonlyMap<string, number>,
) {
  const hasAttempts = Object.hasOwn(result, "attempts");
  const hasRecovery = Object.hasOwn(result, "flaky_recovered");
  if (!hasAttempts && !hasRecovery) return true;
  if (["reused", "reused_from_seq", "reused_from_sha"].some((key) => Object.hasOwn(result, key)))
    return false;
  const { attempts } = result;
  if (
    typeof attempts !== "number" ||
    !Number.isInteger(attempts) ||
    attempts < 2 ||
    attempts > 3 ||
    attempts > 1 + (retries?.get(result.stage) ?? 0)
  )
    return false;
  const recovered = result.exit_code === 0 && (result.termination === undefined || result.termination === "");
  return recovered ? hasRecovery && result.flaky_recovered === true : !hasRecovery;
}
