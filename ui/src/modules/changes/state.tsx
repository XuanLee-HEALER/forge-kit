import { useInteractionState } from "../../interaction-state";
import { type Resource, useResource } from "../../client";
import type { ChangeList, ChangeMode, Topic } from "../../contracts";

export const changeTopics: readonly Topic[] = [
  "ledger.milestone",
  "approval.changed",
  "instance.health",
  "session.activity",
];

export interface ChangeScope {
  repo?: string;
  mode: ChangeMode;
  commit?: string;
}

interface ChangeRequest {
  scope: ChangeScope;
  scopeVersion: number;
  version: number;
  observedRevision: number;
  observedConnection?: number;
  previousControls?: ChangeList;
  refreshing?: { before: Resource<ChangeList>; patchVersion: number };
}

/** Git requests advance only on user actions; a refresh rechecks the directory before its patch. */
export function useChangeRequest(
  base: string,
  taskId: string,
  scope: ChangeScope,
  revision: number,
  connectionRevision?: number,
) {
  const [request, setRequest] = useInteractionState<ChangeRequest>(
    "changes.request",
    {
      scope,
      scopeVersion: 0,
      version: 0,
      observedRevision: revision,
      observedConnection: connectionRevision,
    },
    ({ previousControls, refreshing, ...selectors }) => selectors,
  );
  const params = changeParameters(request.scope);
  const list = useResource<ChangeList>(`${base}/changes?${params}`, request.version);
  const ready =
    list.resource.state === "ready" && matchesScope(list.resource.value, taskId, request.scope)
      ? list.resource
      : undefined;
  const controls = ready?.value ?? request.previousControls;
  const refresh = () => {
    setRequest((current) => ({
      ...current,
      version: current.version + 1,
      observedRevision: revision,
      observedConnection: connectionRevision,
      refreshing: { before: list.resource, patchVersion },
    }));
  };
  const selectScope = (next: ChangeScope) => {
    if (
      next.repo === ready?.value.selected?.repo &&
      next.mode === ready?.value.selected?.mode &&
      (next.commit ?? null) === ready?.value.selected?.commit
    )
      return;
    setRequest((current) => ({
      scope: next,
      scopeVersion: current.scopeVersion + 1,
      version: current.version + 1,
      observedRevision: revision,
      observedConnection: connectionRevision,
      previousControls: controls,
    }));
  };
  const patchVersion =
    request.refreshing && (!ready || ready === request.refreshing.before || ready.updateError)
      ? request.refreshing.patchVersion
      : request.version;
  return {
    list: { resource: list.resource, retry: refresh },
    scope: request.scope,
    scopeVersion: request.scopeVersion,
    controls,
    patchVersion,
    selectScope,
    refresh,
    stale: revision !== request.observedRevision || connectionRevision !== request.observedConnection,
  };
}

/** Verify that the returned comparison answers the selectors that initiated the request. */
export function matchesScope(list: ChangeList, taskId: string, scope: ChangeScope) {
  if (list.task_id !== taskId) return false;
  const { selected } = list;
  if (!selected) return scope.repo == null && scope.mode === "range" && list.repos.length === 0;
  return (
    selected.repo === (scope.repo ?? list.repos[0]?.repo) &&
    selected.mode === scope.mode &&
    selected.commit === (scope.commit ?? null)
  );
}

/** Build only the comparison selectors exposed by the Git API. */
export function changeParameters({ repo, mode, commit }: ChangeScope) {
  const result = new URLSearchParams({ mode });
  if (repo != null) result.set("repo", repo);
  if (mode === "commit" && commit) result.set("commit", commit);
  return result;
}
