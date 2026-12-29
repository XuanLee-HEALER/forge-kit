import { activeMemoryTasks } from "../ledger/domain-queries/hook-tasks";
import { lstatSync, realpathSync } from "node:fs";
import { resolveTaskCheckout } from "../ledger/task-checkout/checkout";
import { availableHandoffs } from "../ledger/release-checks/release-inspection";
import { projectPhase } from "../ledger/phase/phase-projection";
import { phaseEnabled } from "../ledger/phase/phase-enabled";
import { phaseMemoryRows } from "../ledger/memory/memory-phase";
import { renderMemory, taskMemory } from "../ledger/memory/memory";
import { memoryText, trimUtf8 } from "../ledger/memory/memory-text";
import { fitRelayRow, latestRelay, relayRows } from "../ledger/relay/relay-projection";
import { Ledger } from "../ledger/store";
import { ledgerDbPath, type TaskRecord } from "../ledger/base/types";
import { isPathWithin } from "../shared/fs-safe";

const maximumTasks = 8;
const maximumBytes = 4096;
const header = "[Workbench Active Task Ledgers]";
const lookUp = "See forge ledger list --json and forge ledger memory <task_id> --json.";

type MemoryFocus = { sessionId?: string; cwd?: string; byteBudget?: number };

/** Project bounded active-task context from one read-only snapshot, expanding only matched tasks. */
export function readHookMemory(root: string, focus: MemoryFocus = {}): string {
  if (!lstatSync(ledgerDbPath(root), { throwIfNoEntry: false })) return "";
  const ledger = new Ledger(root, { readonly: true });
  try {
    return ledger.db.transaction(() => formatHookMemory(ledger, focus)).deferred();
  } finally {
    ledger.closeDb();
  }
}

/** Resolve the active task attached to the most specific verified checkout containing the hook cwd. */
function directoryTask(ledger: Ledger, tasks: TaskRecord[], cwd?: string): string | undefined {
  if (!cwd) return;
  let canonical: string;
  try {
    canonical = realpathSync(cwd);
  } catch {
    return;
  }
  let best: { id: string; length: number } | undefined;
  for (const { task_id } of tasks) {
    for (const row of ledger.getTaskRepos(task_id)) {
      try {
        const checkout = resolveTaskCheckout(ledger.workbenchRoot, row);
        if (!checkout.registered) continue;
        const dir = realpathSync(checkout.dir);
        if (dir.length > (best?.length ?? 0) && isPathWithin(dir, canonical)) {
          best = { id: task_id, length: dir.length };
        }
      } catch {
        // An unavailable or unverifiable checkout cannot identify the current task.
      }
    }
  }
  return best?.id;
}

/** Choose the bounded compact envelope for focused phase tasks, keeping ordinary PostCompact behavior. */
export function hasFocusedPhaseMemory(root: string, focus: MemoryFocus): boolean {
  if (!lstatSync(ledgerDbPath(root), { throwIfNoEntry: false })) return false;
  const ledger = new Ledger(root, { readonly: true });
  try {
    return ledger.db
      .transaction(() => {
        const tasks = activeMemoryTasks(ledger.db, focus.sessionId?.trim() || null);
        const directory = directoryTask(ledger, tasks, focus.cwd);
        const focused = tasks.filter((task) => task.session_match || task.task_id === directory);
        return (focused.length ? focused : tasks).some((task) => phaseEnabled(ledger, task.task_id));
      })
      .deferred();
  } finally {
    ledger.closeDb();
  }
}

/** Prioritize the hook session, followed by checkout focus, then fit whole entries into the byte budget. */
function formatHookMemory(ledger: Ledger, focus: MemoryFocus): string {
  const budget = Math.min(maximumBytes, focus.byteBudget ?? maximumBytes);
  const handoffs = availableHandoffs(ledger).length;
  const quiet = handoffs
    ? `Handoffs awaiting release: ${handoffs} (run forge ledger release create --from-handoffs --title "<title>")`
    : "";
  const tasks = activeMemoryTasks(ledger.db, focus.sessionId?.trim() || null);
  if (!tasks.length) return Buffer.byteLength(quiet) <= budget ? quiet : "";

  const focused = new Set(tasks.filter((task) => task.session_match).map((task) => task.task_id));
  const directory = directoryTask(ledger, tasks, focus.cwd);
  if (directory) focused.add(directory);
  const byId = new Map(tasks.map((task) => [task.task_id, task]));
  const entries = [
    ...focused,
    ...tasks.filter((task) => !focused.has(task.task_id)).map((task) => task.task_id),
  ].slice(0, maximumTasks);
  const join = (lines: string[], remaining: number) => {
    const omission = remaining ? `${remaining} more active tasks omitted. ` : "";
    return [header, ...lines, quiet, omission + lookUp].filter(Boolean).join("\n");
  };
  if (Buffer.byteLength(join([], tasks.length)) > budget)
    return Buffer.byteLength(lookUp) <= budget ? lookUp : "";
  const lines: string[] = [];
  const expanded = Math.min(focused.size, maximumTasks);
  for (const id of entries) {
    const remaining = tasks.length - lines.length;
    const available = budget - Buffer.byteLength(join(lines, remaining)) - 1;
    const task = byId.get(id)!;
    const branches = ledger
      .getTaskRepos(id)
      .map((row) => `${memoryText(row.repo, 60)}:${memoryText(row.branch, 80)}`);
    let line = focused.has(id)
      ? renderMemory(taskMemory(ledger, id), Math.floor(available / (expanded - lines.length))).trimEnd()
      : `- ${memoryText(id, 80)} (${task.status}): ${memoryText(task.title, 100)}${branches.length ? ` [${branches.join(", ")}]` : ""}`;
    if (!line) break;
    if (Buffer.byteLength(line) > available) {
      if (focused.has(id) || available < 100) break;
      line = trimUtf8(line, available - 3) + "…";
    }
    if (!focused.has(id)) {
      const phase = projectPhase(ledger, id);
      if (phase) {
        for (const row of phaseMemoryRows(phase).essential) {
          const detail = "\n  Phase · " + row;
          if (Buffer.byteLength(line + detail) > available) break;
          line += detail;
        }
      }
    }
    const relay = !focused.has(id) && task.status === "OPEN" ? latestRelay(ledger, id) : undefined;
    if (relay) {
      let remainingBytes = available - Buffer.byteLength(line);
      for (const row of relayRows(relay, memoryText)) {
        if (remainingBytes < 24) break;
        const detail = "\n  " + fitRelayRow(row, Math.min(300, remainingBytes - 3));
        const length = Buffer.byteLength(detail);
        if (length > remainingBytes) break;
        line += detail;
        remainingBytes -= length;
      }
    }
    lines.push(line);
  }
  return join(lines, tasks.length - lines.length);
}
