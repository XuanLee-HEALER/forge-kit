import { InteractionRegion } from "../../interaction-state";
import { useInteractionState } from "../../interaction-state";
import { taskApi, useResource } from "../../client";
import { Empty, ResourceView } from "../../components";
import type { SessionList } from "../../contracts";
import type { ModuleProps } from "../../registry/types";
import { SessionInspector, type TranscriptPreferences } from "./inspector";
import { AgentSessionTree } from "./list";

export { sessionListTopics } from "./list";

/** Read the tree once and observe a transcript only after a session is selected. */
export function SessionsWorkspace({
  instanceId,
  taskId,
  open,
  revision,
  sessionRevision,
  sessionObservationPending,
  target,
}: ModuleProps) {
  const base = taskId && open ? taskApi(instanceId, taskId) : null;
  const request = useResource<SessionList>(
    base && !sessionObservationPending ? `${base}/sessions` : null,
    sessionRevision ?? revision,
  );
  const [selection, setSelection] = useInteractionState("sessions.selection", () => ({
    target,
    id: target?.kind === "session" ? target.sessionId : undefined,
  }));
  const [preferences, setPreferences] = useInteractionState<TranscriptPreferences>("sessions.preferences", {
    view: "structured",
    kind: "all",
    q: "",
    search: "",
  });
  const selectedId =
    selection.target === target ? selection.id : target?.kind === "session" ? target.sessionId : undefined;
  if (selection.target !== target) setSelection({ target, id: selectedId });
  if (!base) return null;

  return (
    <ResourceView {...request}>
      {(value) => {
        const active = value.sessions.find((session) => session.session_id === selectedId);
        return (
          <div className="session-workspace">
            <InteractionRegion
              stateKey={"sessions.sidebar"}
              className="session-sidebar"
              role="region"
              aria-label="会话树"
              tabIndex={0}
            >
              <AgentSessionTree
                value={value}
                selectedId={selectedId}
                openSession={(id) => setSelection({ target, id })}
              />
            </InteractionRegion>
            <div className="session-detail">
              {active ? (
                <SessionInspector
                  key={active.session_id}
                  base={base}
                  active={active}
                  revision={sessionRevision ?? revision}
                  preferences={preferences}
                  updatePreferences={(patch) => setPreferences((current) => ({ ...current, ...patch }))}
                />
              ) : (
                <Empty>{selectedId ? "此会话已不可用。" : "选择一个会话查看转录。"}</Empty>
              )}
            </div>
          </div>
        );
      }}
    </ResourceView>
  );
}
