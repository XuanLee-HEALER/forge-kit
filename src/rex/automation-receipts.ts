export interface RelayReceipt {
  status: "spawned" | "unavailable" | "failed" | "skipped";
  relay_seq: number | null;
  block_id: string | null;
  guidance: string;
}

export interface RelayOutcome {
  receipt: RelayReceipt;
  ok: boolean;
}

export interface HandoffReceipt {
  status: "dispatched" | "unreachable" | "ambiguous" | "unavailable" | "denied" | "failed";
  target: string | null;
  detail: string;
  guidance: string;
}

export function safeTaskId(task: string): boolean {
  return /^[a-zA-Z0-9._-]{3,80}$/.test(task) && !/^\.+$/.test(task);
}

export function relayReceipt(
  task: string,
  seq: number | null,
  status: RelayReceipt["status"],
  detail: string,
  block: string | null = null,
  recovery: "manual" | "existing" | "unknown" | "ledger" = "manual",
): RelayOutcome {
  const ready = safeTaskId(task) ? "$ready " + task : "$ready <task-id>";
  const guidance = {
    manual:
      "No pane was created. Retry the current relay sequence after resolving the issue, or keep the old session open and run " +
      ready +
      " in a new main session.",
    existing: "Use the already created new session. Keep the old session until ready.",
    unknown:
      "First check whether a new pane exists. If none exists, manually run " + ready + " in a new session.",
    ledger: "Check the current ledger relay witness before running " + ready + " manually.",
  }[recovery];
  return {
    receipt: { status, relay_seq: seq, block_id: block, guidance: detail + ". " + guidance },
    ok: status === "spawned" || (status === "skipped" && recovery === "existing"),
  };
}

export function handoffReceipt(
  status: HandoffReceipt["status"],
  detail: string,
  target: string | null = null,
  uncertain = false,
): HandoffReceipt {
  return {
    status,
    target,
    detail,
    guidance:
      status === "dispatched"
        ? "The target must verify the current handoff witness and use its existing permissions."
        : (uncertain
            ? "First check the target for possible unsubmitted input and avoid resending or submitting automatically. "
            : "") +
          "Verify the current ledger handoff witness and arrange a manual handoff to the intended target.",
  };
}
