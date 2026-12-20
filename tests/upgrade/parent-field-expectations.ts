/** Expected status JSON for a historical task without a parent or SSOT receipt. */
export function upgradedStatus(status: { task: Record<string, unknown>; spec: Record<string, unknown> }) {
  return {
    ...status,
    task: { ...status.task, parent_task_id: null, children: [] },
    spec: { ...status.spec, ssot_confirmed: false, ssot_confirmed_seq: null, ssot_confirmed_sha256: null },
  };
}

/** Expected query JSON after the migration adds a null parent to every historical task. */
export function upgradedQuery(query: { tasks: Record<string, unknown>[] }) {
  return { ...query, tasks: query.tasks.map((task) => ({ ...task, parent_task_id: null })) };
}
