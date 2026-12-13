import { type ComponentChildren, createContext } from "preact";
import { useContext, useState } from "preact/hooks";
import { taskApi, useResource } from "../../client";
import type { ChangeList, ChangeMode, Topic } from "../../contracts";

export const changeTopics: readonly Topic[] = ["ledger.milestone", "instance.health"];

interface ChangeScope {
  repo?: string;
  mode: ChangeMode;
  commit?: string;
}

interface ChangeRequest {
  scope: ChangeScope;
  version: number;
  observedRevision: number;
}

/** Only user choices and explicit refreshes change the resource key. */
function useChangeRequest(base: string | null, revision: number) {
  const [request, setRequest] = useState<ChangeRequest>({
    scope: { mode: "range" },
    version: 0,
    observedRevision: revision,
  });
  const params = changeParameters(request.scope);
  const list = useResource<ChangeList>(base ? `${base}/changes?${params}` : null, request.version);
  const selectScope = (scope: ChangeScope) => {
    setRequest((current) => ({ scope, version: current.version + 1, observedRevision: revision }));
  };
  const refresh = () => selectScope(request.scope);
  return {
    base,
    list: { resource: list.resource, retry: refresh },
    version: request.version,
    selectScope,
    refresh,
    stale: revision !== request.observedRevision,
  };
}

const ChangesContext = createContext<ReturnType<typeof useChangeRequest> | null>(null);

/** Own one directory request for both task modules and keep its lifetime scoped to the task. */
export function ChangesProvider({
  instanceId,
  taskId,
  revision,
  enabled,
  children,
}: {
  instanceId: string;
  taskId: string;
  revision: number;
  enabled: boolean;
  children: ComponentChildren;
}) {
  const request = useChangeRequest(enabled ? taskApi(instanceId, taskId) : null, revision);
  return <ChangesContext.Provider value={request}>{children}</ChangesContext.Provider>;
}

export const useChanges = () => useContext(ChangesContext);

/** Build only the comparison selectors exposed by the Git API. */
export function changeParameters({ repo, mode, commit }: ChangeScope) {
  const result = new URLSearchParams({ mode });
  if (repo != null) result.set("repo", repo);
  if (mode === "commit" && commit) result.set("commit", commit);
  return result;
}
