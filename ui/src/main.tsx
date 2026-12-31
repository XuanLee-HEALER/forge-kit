import { render } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import { instanceApi, instanceHref, SnapshotClient, SnapshotContext, useResource } from "./client";
import { Empty, ResourceView } from "./components";
import type { Instance, Overview } from "./contracts";
import { InstanceCostPage } from "./modules/cost";
import { TaskTreeExpansionProvider } from "./modules/task-tree";
import { QuickJump } from "./quick-jump";
import { useLive } from "./realtime";
import { ModuleStack } from "./registry/stack";
import { useRoute } from "./route";
import { detailTopics, TaskPage } from "./task-workspace";
import { type TopBarProps, useTheme } from "./top-bar";

type RegisteredInstance = Instance & { binding: string };
type Selection = { id: string; root: string; binding?: string; lost: boolean };

const selectedInstance = (instance: RegisteredInstance): Selection => ({
  id: instance.id,
  root: instance.root,
  binding: instance.online === true ? instance.binding : undefined,
  lost: false,
});

function useInstances() {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision((count) => count + 1), []);
  const request = useResource<{ instances: Instance[] }>("/api/instances", revision);
  const resource = request.resource;
  const instances = useMemo(() => {
    if (resource.state !== "ready") return undefined;
    const bindings = resource.binding?.split(",").map((binding) => binding.trim());
    return resource.value.instances.map((instance, index) => ({
      ...instance,
      binding: bindings?.[index] ?? "",
    }));
  }, [resource]);
  return { instances, request, refresh };
}

function App() {
  const { route, navigate } = useRoute();
  const { theme, setTheme } = useTheme();
  const { instances, request, refresh } = useInstances();
  const [selection, setSelection] = useState<Selection>();
  const requested = instances?.find((instance) => instance.id === route.instanceId);
  const retained = selection?.id === route.instanceId ? selection : undefined;
  const changed =
    retained &&
    (retained.root !== requested?.root ||
      (retained.binding && requested?.online === true && retained.binding !== requested.binding));
  const instance = retained?.lost || changed ? undefined : requested;
  useEffect(() => {
    if (!instances) return;
    if (!route.instanceId && instances.length > 0) {
      navigate(instanceHref(instances[0].id), true);
      return;
    }
    if (retained && !retained.lost && changed) setSelection({ ...retained, lost: true });
    else if (instance && (!retained || (!retained.binding && instance.binding && instance.online === true)))
      setSelection(selectedInstance(instance));
  }, [instances, route.instanceId, retained, changed, instance, navigate]);
  const live = useLive(instance, route.taskId, refresh);
  const selectInstance = (id: string) => {
    const selected = instances?.find((entry) => entry.id === id);
    if (!selected) return;
    setSelection(selectedInstance(selected));
    navigate(instanceHref(id));
  };
  const navbar = {
    instance,
    instances,
    selectInstance,
    isTask: Boolean(route.taskId),
    isCost: Boolean(route.cost),
    connection: live.status,
    theme,
    setTheme,
  };
  const registryNotice = request.resource.state !== "loading" && (
    <ResourceView {...request}>{() => null}</ResourceView>
  );
  if (instance) {
    return (
      <InstancePage
        key={JSON.stringify([instance.id, instance.root])}
        instance={instance}
        route={route}
        navigate={navigate}
        live={live}
        refreshRegistry={refresh}
        navbar={navbar}
        registryNotice={registryNotice}
      />
    );
  }
  return (
    <>
      <QuickJump {...{ navbar, route, navigate }} />
      <main class="workspace">
        {registryNotice}
        {request.resource.state !== "failed" && <UnavailableLanding count={instances?.length} />}
      </main>
    </>
  );
}

function UnavailableLanding({ count }: { count?: number }) {
  if (count === undefined) {
    return (
      <div class="loading-note" role="status">
        正在读取登记列表…
      </div>
    );
  }
  return (
    <div class="landing">
      <h1>工作台总览</h1>
      <Empty>
        {count === 0 ? (
          <>
            <strong>尚未登记工作台</strong>
            <p>
              在工作台目录运行 <code>forge ui register</code>。
            </p>
          </>
        ) : (
          <>
            <strong>此工作台当前不可用</strong>
            <p>从上方选择工作台查看当前登记。</p>
          </>
        )}
      </Empty>
    </div>
  );
}

function InstancePage({
  instance,
  route,
  navigate,
  live,
  refreshRegistry,
  navbar,
  registryNotice,
}: {
  instance: RegisteredInstance;
  route: ReturnType<typeof useRoute>["route"];
  navigate: ReturnType<typeof useRoute>["navigate"];
  live: ReturnType<typeof useLive>;
  refreshRegistry: () => void;
  navbar: TopBarProps;
  registryNotice: import("preact").ComponentChildren;
}) {
  const { id, root, binding } = instance;
  const client = useMemo(
    () => new SnapshotClient({ instanceId: id, root, binding, refreshRegistry }),
    [id, root, binding, refreshRegistry],
  );
  useLayoutEffect(() => () => client.dispose(), [client]);
  return (
    <SnapshotContext.Provider key={binding} value={client}>
      <TaskTreeExpansionProvider>
        <InstanceWorkspace {...{ instance, client, route, navigate, live, navbar, registryNotice }} />
      </TaskTreeExpansionProvider>
    </SnapshotContext.Provider>
  );
}

function InstanceWorkspace({
  instance,
  client,
  route,
  navigate,
  live,
  navbar,
  registryNotice,
}: {
  instance: RegisteredInstance;
  client: SnapshotClient;
  route: ReturnType<typeof useRoute>["route"];
  navigate: ReturnType<typeof useRoute>["navigate"];
  live: ReturnType<typeof useLive>;
  navbar: TopBarProps;
  registryNotice: import("preact").ComponentChildren;
}) {
  const { id } = instance;
  const overview = useResource<Overview>(
    `${instanceApi(id)}/overview`,
    live.revision(detailTopics),
    live.overviewCompletion,
  );
  return (
    <>
      <QuickJump
        navbar={{ ...navbar, overview }}
        {...{ route, navigate, client }}
        binding={instance.binding}
      />
      <main class="workspace">
        {registryNotice}
        {(instance.online === false || instance.unavailable_reason) && (
          <p class="warning-note instance-warning" role="status">
            {instance.unavailable_reason || "此工作台离线。"}
          </p>
        )}
        {route.cost ? (
          <InstanceCostPage
            instanceId={id}
            revision={live.revision(["ledger.milestone", "instance.health"])}
          />
        ) : route.taskId ? (
          <TaskPage
            key={route.taskId}
            overview={overview.resource.state === "ready" ? overview.resource.value : undefined}
            instanceId={id}
            taskId={route.taskId}
            tab={route.tab}
            target={route.target}
            live={live}
            navigate={navigate}
          />
        ) : (
          <>
            <div class="view-intro">
              <h1>工作台总览</h1>
            </div>
            <ResourceView {...overview}>
              {(data) => (
                <ModuleStack
                  slot="cockpit"
                  globals
                  live={live}
                  props={{ instanceId: id, overview: data, openDig: () => undefined }}
                />
              )}
            </ResourceView>
          </>
        )}
      </main>
    </>
  );
}

const root = document.querySelector("#app");
if (root) render(<App />, root);
