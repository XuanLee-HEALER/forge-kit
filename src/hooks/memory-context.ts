import { lstatSync } from "node:fs";
import { renderMemory, taskMemory, type TaskMemory } from "../ledger/memory/memory";
import { memoryText } from "../ledger/memory/memory-text";
import { availableHandoffs } from "../ledger/delivery/release-inspection";
import { Ledger } from "../ledger/store";
import { ledgerDbPath, type TaskRecord } from "../ledger/types";

const maximumTasks = 8;
const maximumBytes = 4096;
const header = "[Workbench Active Task Ledgers]";
const lookUp = "See forge ledger list --json and forge ledger memory <task_id> --json.";

function countSuffix(count: number, shown: number): string {
  return count > shown ? ` (+${count - shown} more)` : "";
}

/** Summarize several tasks without suppressing the presence of blockers or pending children. */
function shortMemory(memory: TaskMemory): string {
  const { task, repos, decisions, blockers, pending_absorb } = memory;
  const groups = [
    `${task.task_id} (${task.status}): ${memoryText(task.title, 75)}`,
    blockers.length &&
      `blockers: ${memoryText(blockers[0].blocker_id, 35)} ${memoryText(blockers[0].summary, 55)}${countSuffix(blockers.length, 1)}`,
    pending_absorb.length &&
      `pending absorption: ${memoryText(pending_absorb[0].task_id, 50)}${countSuffix(pending_absorb.length, 1)}`,
    decisions.length &&
      `decisions: ${memoryText(decisions[0].key, 35)}=${memoryText(decisions[0].summary, 55)}${countSuffix(decisions.length, 1)}`,
  ];
  const repoLines = repos.slice(0, 2).map((repo) => {
    const reviews =
      repo.reviews
        .slice(0, 2)
        .map((review) => `${memoryText(review.role, 24)} ${review.status ?? ""} ${review.freshness}`.trim())
        .join(", ") + countSuffix(repo.reviews.length, 2);
    return `  ${memoryText(repo.repo, 45)}:${memoryText(repo.branch, 60)} · review ${reviews || "missing"} · verify ${repo.verification.depth ?? ""} ${repo.verification.status ?? ""} ${repo.verification.freshness} · FAT ${repo.fat.status ?? ""} ${repo.fat.freshness}`;
  });
  if (repos.length > 2) repoLines.push(`  ${repos.length - 2} more repositories`);
  return [`- ${groups.filter(Boolean).join(" | ")}`, ...repoLines].join("\n");
}

type ActiveTask = Pick<TaskRecord, "task_id" | "parent_task_id">;
type Group = { id: string; tasks: ActiveTask[] };

function activeGroups(ledger: Ledger): { groups: Group[]; total: number } {
  const tasks = ledger.db
    .query("SELECT * FROM tasks WHERE status IN ('OPEN', 'HANDED_OFF') ORDER BY updated_at DESC, task_id")
    .all() as TaskRecord[];
  const groups = new Map<string, Group>();
  for (const task of tasks) {
    const id = task.parent_task_id ?? task.task_id;
    let group = groups.get(id);
    if (!group) {
      group = { id, tasks: [] };
      groups.set(id, group);
    }
    if (task.parent_task_id) group.tasks.push(task);
    else group.tasks.unshift(task);
  }
  return { groups: [...groups.values()], total: tasks.length };
}

/** Build the same bounded live memory context for SessionStart and PostCompact. */
export function readHookMemory(root: string): string {
  if (!lstatSync(ledgerDbPath(root), { throwIfNoEntry: false })) return "";
  const ledger = new Ledger(root, { readonly: true });
  try {
    return ledger.db.transaction(() => formatHookMemory(ledger)).deferred();
  } finally {
    ledger.closeDb();
  }
}

function formatHookMemory(ledger: Ledger): string {
  const handoffs = availableHandoffs(ledger).length;
  const quiet = handoffs
    ? `Handoffs awaiting release: ${handoffs} (run forge ledger release create --from-handoffs --title "<title>")`
    : "";
  const { groups, total } = activeGroups(ledger);
  if (!total) return quiet;

  const entries: Array<{ heading: string; memory: TaskMemory }> = [];
  for (const group of groups) {
    if (entries.length === maximumTasks) break;
    const grouped = group.tasks.length > 1 || Boolean(group.tasks[0].parent_task_id);
    for (const [index, task] of group.tasks.entries()) {
      if (entries.length === maximumTasks) break;
      entries.push({
        heading: grouped && index === 0 ? `Parent ${memoryText(group.id, 80)}\n` : "",
        memory: taskMemory(ledger, task.task_id),
      });
    }
  }
  const join = (lines: string[], remaining: number, compact = false) => {
    const omission = remaining ? `${remaining} more active tasks omitted. ` : "";
    return [header, ...lines, quiet, remaining || compact ? omission + lookUp : ""]
      .filter(Boolean)
      .join("\n");
  };
  if (total <= 3) {
    const rich = join(
      entries.map(({ heading, memory }) => heading + memory.markdown.trimEnd()),
      0,
    );
    if (Buffer.byteLength(rich) <= maximumBytes) return rich;
    const overhead =
      Buffer.byteLength(join([], 0)) +
      entries.reduce((bytes, { heading }) => bytes + Buffer.byteLength(heading) + 1, 0);
    const perTask = Math.floor((maximumBytes - overhead) / total);
    return join(
      entries.map(({ heading, memory }) => heading + renderMemory(memory, perTask).trimEnd()),
      0,
    );
  }

  const lines: string[] = [];
  for (const { heading, memory } of entries) {
    const line = heading + shortMemory(memory);
    if (Buffer.byteLength(join([...lines, line], total - lines.length - 1, true)) > maximumBytes) break;
    lines.push(line);
  }
  return join(lines, total - lines.length, true);
}
