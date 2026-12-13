import {
  Activity,
  ArrowLeft,
  Blocks,
  ChevronDown,
  CircleDot,
  FileText,
  GitCompare,
  ListTree,
  MessageSquareText,
  Monitor,
  ReceiptText,
  X,
} from "lucide-preact";
import { render } from "preact";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { costHref, instanceApi, instanceHref, SnapshotClient, SnapshotContext, useResource } from "./client";
import { BindingLine, Empty, ResourceView, State, timestamp } from "./components";
import type { Instance, Overview, Topic } from "./contracts";
import { changeTopics, ChangesProvider } from "./modules/changes/state";
import { InstanceCostPage } from "./modules/cost";
import { sessionListTopics } from "./modules/sessions/list";
import { useTask } from "./modules/task-summary";
import { useLive } from "./realtime";
import { modulesFor } from "./registry";
import { ModuleMount } from "./registry/mount";
import type { DigTarget, ModuleProps, UiModule } from "./registry/types";

const allTopics: Topic[] = ["ledger.milestone", "approval.changed", "instance.health"];
const digModules = modulesFor("task-dig");
const digTargets: Record<DigTarget["kind"], string> = {
  artifact: "spec-run-viewer",
  event: "ledger-events",
  session: "session-inspector",
  diff: "git-diff",
};
const digIcons = {
  "spec-run-viewer": FileText,
  "ledger-events": ListTree,
  "session-inspector": MessageSquareText,
  "git-diff": GitCompare,
  "cost-analytics": ReceiptText,
};

type Theme = "system" | "light" | "dark";
interface Route {
  instanceId?: string;
  taskId?: string;
  cost?: boolean;
}

type RegisteredInstance = Instance & { binding: string };
type Selection = { id: string; root: string; binding?: string; lost: boolean };

const selectedInstance = (instance: RegisteredInstance): Selection => ({
  id: instance.id,
  root: instance.root,
  binding: instance.online === true ? instance.binding : undefined,
  lost: false,
});

function readRoute(): Route {
  const match = /^\/w\/([^/]+)(?:\/tasks\/([^/]+)|(\/cost))?\/?$/.exec(location.pathname);
  try {
    return match
      ? {
          instanceId: decodeURIComponent(match[1]),
          taskId: match[2] ? decodeURIComponent(match[2]) : undefined,
          cost: Boolean(match[3]),
        }
      : {};
  } catch {
    return {};
  }
}

function useRoute() {
  const [route, setRoute] = useState(readRoute);
  const navigate = useCallback((href: string, replace = false) => {
    if (replace) history.replaceState(null, "", href);
    else history.pushState(null, "", href);
    setRoute(readRoute());
  }, []);
  useEffect(() => {
    const onPop = () => setRoute(readRoute());
    const onClick = (event: MouseEvent) => {
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey
      )
        return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || link.origin !== location.origin || !link.pathname.startsWith("/w/") || link.target) return;
      event.preventDefault();
      navigate(link.pathname);
    };
    window.addEventListener("popstate", onPop);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);
  return { route, navigate };
}

function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem("forge-ui-theme");
    return saved === "light" || saved === "dark" ? saved : "system";
  });
  useEffect(() => {
    localStorage.setItem("forge-ui-theme", theme);
    const query = matchMedia("(prefers-color-scheme: dark)");
    const update = () => {
      document.documentElement.dataset.theme =
        theme === "system" ? (query.matches ? "dark" : "light") : theme;
    };
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, [theme]);
  return { theme, setTheme };
}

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
  const connectionLabels = {
    connected: "实时连接",
    connecting: "正在连接",
    reconnecting: "连接中断，正在重连",
    closed: "连接已断开",
  };
  const selectInstance = (id: string) => {
    const selected = instances?.find((entry) => entry.id === id);
    if (!selected) return;
    setSelection(selectedInstance(selected));
    navigate(instanceHref(id));
  };
  return (
    <>
      <header class="masthead">
        <div class="masthead-inner">
          <a class="wordmark" href={instance ? instanceHref(instance.id) : "/"}>
            <span class="brand-icon">
              <Blocks size={22} />
            </span>
            <span>
              Forge <strong>Observatory</strong>
            </span>
          </a>
          <div class="header-controls">
            <span class="connection" data-connection={live.status} role="status">
              <i />
              {connectionLabels[live.status]}
            </span>
            {live.status === "closed" && (
              <button class="reconnect" type="button" onClick={() => location.reload()}>
                重新连接
              </button>
            )}
            <label class="theme-control">
              <Monitor size={16} aria-hidden="true" />
              <select
                aria-label="显示主题"
                value={theme}
                onChange={(event) => setTheme(event.currentTarget.value as Theme)}
              >
                <option value="system">跟随系统</option>
                <option value="light">浅色</option>
                <option value="dark">深色</option>
              </select>
              <ChevronDown size={14} aria-hidden="true" />
            </label>
          </div>
        </div>
      </header>
      <main class="workspace">
        <div class="instance-nav">
          <div class="instance-picker">
            <label for="instance-select">工作台</label>
            <div class="select-shell">
              <select
                id="instance-select"
                value={instance?.id ?? ""}
                onChange={(event) => selectInstance(event.currentTarget.value)}
              >
                <option value="" disabled>
                  {instances?.length ? "选择工作台" : "无登记实例"}
                </option>
                {instances?.map((entry) => (
                  <option value={entry.id} key={entry.id}>
                    {entry.name}
                    {entry.online === false ? "（离线）" : ""}
                  </option>
                ))}
              </select>
              <ChevronDown size={16} aria-hidden="true" />
            </div>
          </div>
          {instance && (
            <nav class="instance-links" aria-label="工作台页面">
              <a
                href={instanceHref(instance.id)}
                aria-current={!route.taskId && !route.cost ? "page" : undefined}
              >
                总览
              </a>
              <a href={costHref(instance.id)} aria-current={route.cost ? "page" : undefined}>
                成本与返工
              </a>
            </nav>
          )}
          {instance && (
            <div class="instance-meta">
              <span class="state" data-state={instance.online === true ? "healthy" : "unavailable"}>
                <i />
                {instance.online === true ? "在线" : instance.online === false ? "离线" : "状态未知"}
              </span>
              <span class="mono">
                {instance.kit_version ? `Kit ${instance.kit_version}` : "Kit 版本未知"}
              </span>
            </div>
          )}
        </div>
        {request.resource.state !== "loading" && <ResourceView {...request}>{() => null}</ResourceView>}
        {instance ? (
          <InstancePage
            key={JSON.stringify([instance.id, instance.root])}
            instance={instance}
            taskId={route.taskId}
            cost={route.cost}
            live={live}
            refreshRegistry={refresh}
          />
        ) : (
          request.resource.state !== "failed" &&
          (instances ? (
            <div class="landing">
              <h1>工作台总览</h1>
              <Empty>
                {instances.length === 0 ? (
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
          ) : (
            <div class="loading-note" role="status">
              正在读取登记列表…
            </div>
          ))
        )}
      </main>
    </>
  );
}

function Health({ instance, revision }: { instance: Instance; revision: number }) {
  const request = useResource<Overview>(`${instanceApi(instance.id)}/overview`, revision);
  return (
    <ResourceView {...request}>
      {({ doctor }) => (
        <details class="health">
          <summary>
            <Activity size={17} />
            <span>Doctor</span>
            <State state={doctor.status} />
            <ChevronDown size={15} />
          </summary>
          <div class="health-details">
            <p>{doctor.scope}</p>
            <time>{timestamp(doctor.checked_at)}</time>
            {doctor.issues.length > 0 && (
              <ul>
                {doctor.issues.map((issue, index) => (
                  <li key={index}>
                    <code>{issue.check}</code> {issue.message}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </details>
      )}
    </ResourceView>
  );
}

function TaskHeader({
  instance,
  taskId,
  revision,
  openDrawer,
}: {
  instance: Instance;
  taskId: string;
  revision: number;
  openDrawer: (id: string, target?: DigTarget) => void;
}) {
  const request = useTask(instance.id, taskId, revision);
  const detail = request.resource.state === "ready" ? request.resource.value : null;
  return (
    <header class="task-heading">
      <a class="back-link" href={instanceHref(instance.id)}>
        <ArrowLeft size={16} />
        工作台总览
      </a>
      <div class="task-heading-title">
        <div>
          <code>{taskId}</code>
          {detail && <h1>{detail.task.title}</h1>}
        </div>
        {detail && <State state={detail.readiness.state} />}
      </div>
      <ResourceView {...request}>
        {(detail) => (
          <div class="task-attachments" aria-label="当前仓库版本">
            {detail.readiness.attachments.length > 0
              ? detail.readiness.attachments.map((entry, index) => (
                  <BindingLine
                    key={index}
                    repo={entry.repo}
                    branch={entry.branch}
                    sha={entry.head_sha}
                    freeze={entry.freeze_seq}
                  />
                ))
              : detail.task_repos.map((entry, index) => (
                  <BindingLine key={index} repo={entry.repo} branch={entry.branch} sha={entry.head_sha} />
                ))}
          </div>
        )}
      </ResourceView>
      <div class="drawer-toolbar">
        {digModules.map((entry) => {
          const Icon = digIcons[entry.id as keyof typeof digIcons] ?? CircleDot;
          return (
            <button class="control" type="button" key={entry.id} onClick={() => openDrawer(entry.id)}>
              <Icon size={16} />
              {entry.title}
            </button>
          );
        })}
      </div>
    </header>
  );
}

function InstancePage({
  instance,
  taskId,
  cost,
  live,
  refreshRegistry,
}: {
  instance: RegisteredInstance;
  taskId?: string;
  cost?: boolean;
  live: ReturnType<typeof useLive>;
  refreshRegistry: () => void;
}) {
  const { id, root, binding } = instance;
  const client = useMemo(
    () => new SnapshotClient({ instanceId: id, root, binding, refreshRegistry }),
    [id, root, binding, refreshRegistry],
  );
  useLayoutEffect(() => () => client.dispose(), [client]);
  return (
    <SnapshotContext.Provider key={binding} value={client}>
      <div class="view-intro">
        <div>
          {!taskId && !cost && <h1>工作台总览</h1>}
          <p class="instance-path mono">{root}</p>
          {instance.unavailable_reason && <p class="warning-note">{instance.unavailable_reason}</p>}
        </div>
        <Health instance={instance} revision={live.revision(allTopics)} />
      </div>
      {cost ? (
        <InstanceCostPage instanceId={id} revision={live.revision(changeTopics)} />
      ) : taskId ? (
        <TaskPage key={taskId} instance={instance} taskId={taskId} live={live} />
      ) : (
        <ModuleStack live={live} props={{ instanceId: id, openDig: () => undefined }} />
      )}
    </SnapshotContext.Provider>
  );
}

/** Task-local controls and lazy drawers begin with their defaults for each task route. */
function TaskPage({
  instance,
  taskId,
  live,
}: {
  instance: Instance;
  taskId: string;
  live: ReturnType<typeof useLive>;
}) {
  const [drawer, setDrawer] = useState<{ id: string; target?: DigTarget } | undefined>(() => {
    const initial = digModules.find((entry) => entry.defaultOpen);
    return initial ? { id: initial.id } : undefined;
  });
  const openDrawer = (id: string, target?: DigTarget) => setDrawer({ id, target });
  const openDig = (target: DigTarget) => openDrawer(digTargets[target.kind], target);
  const current = digModules.find((entry) => entry.id === drawer?.id);
  const sessionRevision = live.revision(sessionListTopics, taskId);
  const props = { instanceId: instance.id, taskId, openDig, sessionRevision };
  return (
    <ChangesProvider
      instanceId={instance.id}
      taskId={taskId}
      revision={live.revision(changeTopics, taskId, false)}
    >
      <TaskHeader
        instance={instance}
        taskId={taskId}
        revision={live.revision(allTopics, taskId)}
        openDrawer={openDrawer}
      />
      <ModuleStack live={live} props={props} />
      {current && (
        <Drawer
          key={current.id}
          title={current.title}
          wide={current.id === "git-diff"}
          close={() => setDrawer(undefined)}
        >
          <ModuleMount
            entry={current}
            props={{
              ...props,
              open: true,
              revision: live.revision(current.topics, taskId),
              connectionRevision: live.connectionRevision,
              target: drawer?.target,
            }}
          />
        </Drawer>
      )}
    </ChangesProvider>
  );
}

function ModuleStack({
  live,
  props,
}: {
  live: ReturnType<typeof useLive>;
  props: Omit<ModuleProps, "open" | "revision">;
}) {
  return (
    <div class="module-stack">
      {[...modulesFor(props.taskId ? "task-summary" : "cockpit"), ...modulesFor("global")].map((entry) => (
        <SlotModule
          key={entry.id}
          entry={entry}
          props={{
            ...props,
            revision: live.revision(entry.topics, entry.slot === "task-summary" ? props.taskId : undefined),
          }}
        />
      ))}
    </div>
  );
}

function SlotModule({ entry, props }: { entry: UiModule; props: Omit<ModuleProps, "open"> }) {
  const [open, setOpen] = useState(entry.defaultOpen);
  if (entry.defaultOpen) return <ModuleMount entry={entry} props={{ ...props, open }} />;
  return (
    <section class="optional-module">
      <button class="control" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {entry.title}
        <ChevronDown size={15} />
      </button>
      <ModuleMount entry={entry} props={{ ...props, open }} />
    </section>
  );
}

function Drawer({
  title,
  wide,
  close,
  children,
}: {
  title: string;
  wide: boolean;
  close: () => void;
  children: import("preact").ComponentChildren;
}) {
  const element = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = element.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  return (
    <dialog
      ref={element}
      class={wide ? "drawer-dialog change-dialog" : "drawer-dialog"}
      aria-labelledby="drawer-title"
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) {
          const rect = event.currentTarget.getBoundingClientRect();
          if (event.clientX < rect.left || event.clientX > rect.right) close();
        }
      }}
    >
      <header>
        <h2 id="drawer-title">{title}</h2>
        <button type="button" class="icon-control" aria-label="关闭抽屉" onClick={close}>
          <X size={20} />
        </button>
      </header>
      <div class="drawer-body">{children}</div>
    </dialog>
  );
}

const root = document.querySelector("#app");
if (root) render(<App />, root);
