import { lstatSync, realpathSync } from "node:fs";
import { resolveTaskCheckout } from "../ledger/checkout";
import { availableHandoffs } from "../ledger/delivery/release-inspection";
import { renderMemory, taskMemory } from "../ledger/memory/memory";
import { memoryText, trimUtf8 } from "../ledger/memory/memory-text";
import { latestRelay, relayRows } from "../ledger/relay/relay-projection";
import { Ledger } from "../ledger/store";
import { ledgerDbPath, type TaskRecord } from "../ledger/types";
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

/** Prioritize the hook session, followed by checkout focus, then fit whole entries into the byte budget. */
function formatHookMemory(ledger: Ledger, focus: MemoryFocus): string {
  const budget = Math.min(maximumBytes, focus.byteBudget ?? maximumBytes);
  const handoffs = availableHandoffs(ledger).length;
  const quiet = handoffs
    ? `Handoffs awaiting release: ${handoffs} (run forge ledger release create --from-handoffs --title "<title>")`
    : "";
  const tasks = ledger.db
    .query<TaskRecord & { session_match: number }, [string | null]>(
      `SELECT t.*, EXISTS (
         SELECT 1 FROM events e WHERE e.task_id=t.task_id AND e.session_id=?
       ) AS session_match FROM tasks t
       WHERE t.status IN ('OPEN', 'HANDED_OFF')
       ORDER BY t.updated_at DESC, t.task_id`,
    )
    .all(focus.sessionId?.trim() || null);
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
    if (!line || Buffer.byteLength(line) > available) break;
    const relay = !focused.has(id) && task.status === "OPEN" ? latestRelay(ledger, id) : undefined;
    if (relay) {
      let remainingBytes = available - Buffer.byteLength(line);
      for (const row of relayRows(relay, memoryText)) {
        const shortened = Buffer.byteLength(row) > 300 ? trimUtf8(row, 297) + "…" : row;
        const detail = "\n  " + shortened;
        const length = Buffer.byteLength(detail);
        if (length > remainingBytes) continue;
        line += detail;
        remainingBytes -= length;
      }
    }
    lines.push(line);
  }
  return join(lines, tasks.length - lines.length);
}
