import { createRoot } from "react-dom/client";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { instanceApi, taskApi, SnapshotClient, SnapshotContext, useResource } from "./client";
import { ResourceView } from "./components";
import { InteractionProvider, InteractionViewport } from "./interaction-state";
import { ModuleStack } from "./registry/stack";
import { InstanceCostPage } from "./modules/cost";
import { TaskTreeExpansionProvider } from "./modules/task-tree";
import { QuickJump } from "./quick-jump";
import { useLive } from "./realtime";
import { useRoute } from "./route";
import { Home, Workspace, type HomeData, type WorkspaceData } from "./telemetry";
import type { WorkflowData } from "./pipeline";
import { TaskPage, detailTopics } from "./task-workspace";
import { type TopBarProps, useTheme } from "./top-bar";

function App() {
  const { route, navigate, clearTarget } = useRoute();
  const { theme, setTheme } = useTheme();
  const [epoch, setEpoch] = useState(0);
  const refreshRegistry = useCallback(() => {
    clearTarget();
    setEpoch((value) => value + 1);
  }, [clearTarget]);
  const previous = useRef<{ id?: string; client: SnapshotClient }>(undefined);
  const client = useMemo(() => {
    const home = previous.current?.client.get<HomeData>("/api/home");
    const registered =
      previous.current?.id !== route.instanceId && home?.state === "ready"
        ? home.value.instances.find((row) => row.id === route.instanceId && row.online === true)
        : undefined;
    const next = new SnapshotClient(
      route.instanceId
        ? {
            instanceId: route.instanceId,
            root: registered?.root,
            binding: registered?.binding,
            refreshRegistry,
          }
        : undefined,
    );
    previous.current = { id: route.instanceId, client: next };
    return next;
  }, [route.instanceId, epoch, refreshRegistry]);
  useLayoutEffect(() => () => client.dispose(), [client]);
  const [, setBindingRevision] = useState(0);
  useLayoutEffect(() => client.subscribeStatus(() => setBindingRevision((value) => value + 1)), [client]);
  const invalidate = useCallback(
    (id?: string, rechecking?: boolean) => {
      client.withdraw(id, rechecking);
    },
    [client],
  );
  const live = useLive(
    route.instanceId,
    route.taskId,
    invalidate,
    !!route.instanceId &&
      !!route.taskId &&
      client.verificationState.confirmed &&
      client.get(`${taskApi(route.instanceId, route.taskId)}/workflow`).state === "ready" &&
      (route.tab === "sessions" || route.tab === "changes"),
  );
  return (
    <SnapshotContext.Provider value={client}>
      <TaskTreeExpansionProvider key={JSON.stringify([route.instanceId, epoch])}>
        <InteractionProvider
          key={JSON.stringify([route.instanceId, route.taskId, epoch])}
          resetVersion={client.verificationState.interactionVersion}
          navigation={route}
          rechecking={() => client.verificationState.rechecking}
        >
          <Page
            key={JSON.stringify([route.instanceId, route.taskId, epoch])}
            {...{ route, navigate, client, live }}
            navbar={{
              instanceId: route.instanceId,
              taskId: route.taskId,
              isCost: Boolean(route.cost),
              theme,
              setTheme,
              connection: live.status,
              retry: refreshRegistry,
            }}
          />
        </InteractionProvider>
      </TaskTreeExpansionProvider>
    </SnapshotContext.Provider>
  );
}
function Page({
  route,
  navigate,
  client,
  live,
  navbar,
}: Pick<ReturnType<typeof useRoute>, "route" | "navigate"> & {
  client: SnapshotClient;
  live: ReturnType<typeof useLive>;
  navbar: TopBarProps;
}) {
  const id = route.instanceId;
  const task = route.taskId;
  const path = id ? (task ? `${taskApi(id, task)}/workflow` : `${instanceApi(id)}/workspace`) : "/api/home";
  const request = useResource<HomeData | WorkspaceData | WorkflowData>(
    path,
    live.revision(detailTopics, task),
    live.completion(task ? "workflow" : id ? "workspace" : "home"),
  );
  const data = request.resource.state === "ready" ? request.resource.value : undefined;
  const [, setStatusRevision] = useState(0);
  useLayoutEffect(() => client.subscribeStatus(() => setStatusRevision((value) => value + 1)), [client]);
  const status = client.visibleStatus();
  return (
    <>
      <QuickJump
        navbar={{
          ...navbar,
          ...status,
          instanceName: data && "instance" in data ? data.instance.name : undefined,
          taskTitle: data && "task" in data ? data.task.title : undefined,
        }}
        workspace={data && "instance" in data ? data : undefined}
        {...{ route, navigate, client, live }}
      />
      <main className="workspace">
        <ResourceView
          {...request}
          retry={
            request.resource.state === "failed" &&
            request.resource.invalidated &&
            !(id && client.verificationState.rechecking)
              ? navbar.retry
              : request.retry
          }
        >
          {(value) =>
            !id ? (
              <Home data={value as HomeData} />
            ) : (
              <InteractionViewport>
                {task ? (
                  <TaskPage
                    instanceId={id}
                    taskId={task}
                    tab={route.tab}
                    target={route.target}
                    live={live}
                    navigate={navigate}
                    workflow={value as WorkflowData}
                  />
                ) : route.cost ? (
                  <InstanceCostPage instanceId={id} revision={live.revision(detailTopics)} />
                ) : (
                  <>
                    <Workspace data={value as WorkspaceData} instanceId={id} live={live} />
                    <ModuleStack
                      slot="cockpit"
                      globals
                      live={live}
                      props={{
                        instanceId: id,
                        workspace: value as WorkspaceData,
                        connectionRevision: live.connectionRevision,
                        openDig: () => {},
                      }}
                    />
                  </>
                )}
              </InteractionViewport>
            )
          }
        </ResourceView>
      </main>
    </>
  );
}
const root = document.querySelector("#app");
if (root) createRoot(root).render(<App />);
