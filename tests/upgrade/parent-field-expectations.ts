/** Expected status JSON for a historical task without a parent or SSOT receipt.
 * A frozen task inherits its historical review evidence floor for each role.
 */
export function upgradedStatus(status: { task: Record<string, unknown>; spec: Record<string, unknown> }) {
  const historicalFloor = (status.spec.evidence_floor_seq as { review: number } | undefined)?.review;
  return {
    ...status,
    task: { ...status.task, parent_task_id: null, children: [] },
    spec: {
      ...status.spec,
      ssot_confirmed: false,
      ssot_confirmed_seq: null,
      ssot_confirmed_sha256: null,
      ...(typeof status.spec.freeze_seq === "number" && {
        review_floor_seq: {
          business: historicalFloor,
          quality: historicalFloor,
          simplify: historicalFloor,
          comments: historicalFloor,
        },
      }),
    },
  };
}

/** Expected query JSON after the migration adds a null parent to every historical task. */
export function upgradedQuery(query: { tasks: Record<string, unknown>[] }) {
  return { ...query, tasks: query.tasks.map((task) => ({ ...task, parent_task_id: null })) };
}
