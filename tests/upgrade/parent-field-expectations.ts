/** Expected status JSON for a historical task after the parent field migration. */
export function upgradedStatus(status: { task: Record<string, unknown> }) {
  return { ...status, task: { ...status.task, parent_task_id: null, children: [] } };
}

/** Expected query JSON after the migration adds a null parent to every historical task. */
export function upgradedQuery(query: { tasks: Record<string, unknown>[] }) {
  return { ...query, tasks: query.tasks.map((task) => ({ ...task, parent_task_id: null })) };
}
