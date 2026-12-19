import { basename, isAbsolute } from "node:path";
import { resolveCdTarget, splitLeadingEnv } from "../../shared/shell-command";
import { evidenceShellCalls } from "../../shared/shell-segments";
import { findWorkbenchRoot } from "../../workbench/config";
import type { Evidence } from "../archive/summary-evidence";
import { shellExecution } from "../archive/trace-output";
import { string, turnId, type RolloutRecord } from "./rollout-record";

export type CloseCapture = {
  taskId: string;
  sessionId: string;
  closedAt: string;
  tipHash: string;
  workbenchRoot: string;
};

/** Bind the observation to the close event and task revision that this command committed. */
export function currentClose(evidence: Evidence, close: CloseCapture | undefined) {
  if (!close) return;
  const { task, events } = evidence;
  const event = events.at(-1);
  if (
    task.status !== "CLOSED" ||
    task.task_id !== close.taskId ||
    task.tip_hash !== close.tipHash ||
    task.closed_at !== close.closedAt ||
    event?.event_type !== "TASK_CLOSED" ||
    event.entry_hash !== close.tipHash ||
    event.session_id !== close.sessionId ||
    event.ts !== close.closedAt
  )
    return;
  const resumed = events.findLast(
    ({ event_type }) => event_type === "TASK_REOPENED" || event_type === "TASK_RESUMED",
  );
  return {
    ...close,
    lifecycleStart: Math.max(Date.parse(task.created_at), Date.parse(resumed?.ts ?? task.created_at)),
  };
}

type CurrentClose = NonNullable<ReturnType<typeof currentClose>>;
const flagOptions = new Set(["--force", "--force-incomplete"]);
const valueOptions = new Set(["--summary", "--session-id", "--reason", "--actor"]);

function closeArgument(args: string[]) {
  let operand: string | undefined;
  let options = true;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("-")) {
      if (flagOptions.has(arg)) continue;
      const equal = arg.indexOf("=");
      if (!valueOptions.has(equal === -1 ? arg : arg.slice(0, equal))) return;
      if (equal === -1 && (args[++index] === undefined || args[index].startsWith("--"))) return;
      continue;
    }
    if (operand !== undefined) return;
    operand = arg;
  }
  return operand;
}

/** Find a unique literal close invocation in a supported shell sequence and verify its workbench. */
function closesTask(command: string, directory: string | null, close: CurrentClose) {
  const statements = evidenceShellCalls(command, true);
  if (!statements) return false;
  let cwd = directory && isAbsolute(directory) ? directory : null;
  let matched = false;
  for (const { words, redirected } of statements) {
    const {
      envToks,
      cmdToks: [executable, ...args],
    } = splitLeadingEnv(words);
    const name = executable && basename(executable);
    if (name === "forge" && args[0] === "ledger" && args[1] === "close") {
      if (
        matched ||
        redirected ||
        !cwd ||
        envToks.some((value) => !value.startsWith("PATH=")) ||
        words.some((word) => !word.isEnvAssign && word.hasExpansion) ||
        closeArgument(args.slice(2)) !== close.taskId
      )
        return false;
      try {
        if (findWorkbenchRoot(cwd, true) !== close.workbenchRoot) return false;
      } catch {
        return false;
      }
      matched = true;
      continue;
    }
    if (!name || name === "export") {
      if ((name ? args : envToks).some((value) => !value.startsWith("PATH="))) return false;
      continue;
    }
    if (
      words.some((word) => word.hasExpansion) ||
      [
        "alias",
        "unalias",
        "eval",
        "source",
        ".",
        "exec",
        "exit",
        "return",
        "set",
        "env",
        "command",
        "builtin",
      ].includes(name)
    )
      return false;
    if (name === "cd") {
      if (redirected || args.length !== 1 || args[0].startsWith("-") || (!cwd && !isAbsolute(args[0])))
        return false;
      cwd = resolveCdTarget(cwd, null, words);
    }
  }
  return matched;
}

/** Prove the last submitted tool call is this close, pending in the active, open turn. */
export function observedCloseInterval(
  records: RolloutRecord[],
  open: { id: string; start: string; index: number },
  captured: number,
  close: CurrentClose,
): [number, number] | undefined {
  const start = Date.parse(open.start);
  const closed = Date.parse(close.closedAt);
  if (!(start <= closed && start <= captured && closed <= captured)) return;
  let cwd: string | null = null;
  let latest: string | undefined;
  const pending = new Set<string>();
  const calls = new Set<string>();
  const outputs = new Set<string>();
  let latestPosition: number | null = null;
  for (const [index, record] of records.entries()) {
    const { type, payload, ts, ordinal } = record;
    if (ordinal !== null) {
      if (latestPosition !== null && ordinal <= latestPosition) return;
      latestPosition = ordinal;
    }
    if (type === "session_meta" || type === "turn_context") {
      if (index > open.index && type === "turn_context" && turnId(payload) && turnId(payload) !== open.id)
        return;
      cwd = string(payload.cwd) ?? cwd;
    }
    const kind = type === "response_item" ? string(payload.type) : type;
    const id = string(payload.call_id);
    if (kind === "function_call_output" || kind === "custom_tool_call_output") {
      if (id) {
        outputs.add(id);
        pending.delete(id);
      }
    } else if (kind === "function_call" || kind === "custom_tool_call") {
      if (id && calls.has(id)) return;
      if (id) calls.add(id);
      if (index <= open.index) continue;
      latest = undefined;
      const shell = shellExecution({
        name: string(payload.name) ?? "",
        namespace: string(payload.namespace),
        parameters: payload.arguments ?? payload.input,
      });
      const invoked = ts ? Date.parse(ts) : NaN;
      const callTurn = turnId(payload);
      if (
        id &&
        shell &&
        (!callTurn || callTurn === open.id) &&
        invoked >= Math.max(start, close.lifecycleStart) &&
        invoked <= closed &&
        closesTask(shell.cmd, shell.workdir ?? cwd, close)
      ) {
        if (outputs.has(id)) return;
        pending.add(id);
        latest = id;
      }
    } else if (
      kind === "message" ||
      (type === "event_msg" &&
        ["user_message", "agent_message", "item_completed"].includes(string(payload.type) ?? ""))
    )
      latest = undefined;
  }
  if (latest && pending.size === 1 && pending.has(latest)) return [start, captured];
}
