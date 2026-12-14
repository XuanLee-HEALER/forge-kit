import { Activity, Blocks, ChevronDown, Monitor, RotateCw, Search } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { costHref, instanceHref, type useResource } from "./client";
import { ResourceView, State, timestamp } from "./components";
import type { Instance, Overview } from "./contracts";
import type { Connection } from "./realtime";

type Theme = "system" | "light" | "dark";
type OverviewRequest = ReturnType<typeof useResource<Overview>>;
const connectionLabels: Record<Connection, string> = {
  connected: "实时连接",
  connecting: "正在连接",
  reconnecting: "连接中断，正在重连",
  closed: "连接已断开",
};

/** Apply the remembered preference and track system color changes while system mode is selected. */
export function useTheme() {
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

function Health({ root, request }: { root: string; request: OverviewRequest }) {
  const resource = request.resource;
  const doctor = resource.state === "ready" ? resource.value.doctor : undefined;
  const doctorStatus = resource.state === "loading" ? "正在读取…" : "读取失败";
  return (
    <details class="health">
      <summary>
        <Activity size={16} aria-hidden="true" />
        <span>Doctor</span>
        {doctor ? <State state={doctor.status} /> : <small>{doctorStatus}</small>}
        {resource.state === "ready" && resource.updateError && (
          <small class="health-update-error">更新失败</small>
        )}
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      <div class="health-details" role="region" aria-label="Doctor" tabIndex={0}>
        <p class="instance-path mono">{root}</p>
        <ResourceView {...request}>
          {({ doctor }) => (
            <>
              <p>{doctor.scope}</p>
              <time dateTime={doctor.checked_at} title={doctor.checked_at}>
                {timestamp(doctor.checked_at)}
              </time>
              {doctor.issues.length > 0 ? (
                <ul>
                  {doctor.issues.map((issue, index) => (
                    <li key={index}>
                      <code>{issue.check}</code> {issue.message}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>
                  {doctor.status === "unknown" || doctor.status === "unavailable"
                    ? "没有可用的检查结果。"
                    : "没有发现问题。"}
                </p>
              )}
            </>
          )}
        </ResourceView>
      </div>
    </details>
  );
}

export interface TopBarProps {
  instance?: Instance;
  instances?: Instance[];
  selectInstance: (id: string) => void;
  isTask: boolean;
  isCost: boolean;
  connection: Connection;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  overview?: OverviewRequest;
}

const quickJumpShortcut = /Mac|iPhone|iPad|iPod/.test(navigator.platform) ? "⌘K" : "Ctrl+K";

/** Display instance navigation, registration health and display controls on every route. */
export function TopBar({
  instance,
  instances,
  selectInstance,
  isTask,
  isCost,
  connection,
  theme,
  setTheme,
  overview,
  openQuickJump,
}: TopBarProps & { openQuickJump: (trigger: HTMLButtonElement) => void }) {
  return (
    <header class="masthead">
      <div class="masthead-inner">
        <div class="header-navigation">
          <a
            class="wordmark"
            href={instance ? instanceHref(instance.id) : "/"}
            aria-label="Forge Observatory"
          >
            <span class="brand-icon">
              <Blocks size={19} aria-hidden="true" />
            </span>
            <span class="wordmark-label">
              Forge <strong>Observatory</strong>
            </span>
          </a>
          <div class="instance-picker">
            <label class="visually-hidden" for="instance-select">
              工作台
            </label>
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
              <ChevronDown size={14} aria-hidden="true" />
            </div>
          </div>
          {instance && (
            <nav class="instance-links" aria-label="工作台页面">
              <a href={instanceHref(instance.id)} aria-current={!isTask && !isCost ? "page" : undefined}>
                总览
              </a>
              <a href={costHref(instance.id)} aria-current={isCost ? "page" : undefined}>
                成本与返工
              </a>
            </nav>
          )}
        </div>
        <div class="header-controls">
          {instance && (
            <div class="instance-meta">
              <span
                class="state"
                data-state={
                  instance.online === true ? "healthy" : instance.online === false ? "unavailable" : "unknown"
                }
              >
                <i />
                {instance.online === true ? "在线" : instance.online === false ? "离线" : "状态未知"}
              </span>
              <span class="mono" title={instance.kit_version ? `Kit ${instance.kit_version}` : undefined}>
                {instance.kit_version ? (
                  <>
                    <span class="instance-version-prefix">Kit </span>
                    {instance.kit_version}
                  </>
                ) : (
                  "Kit 版本未知"
                )}
              </span>
            </div>
          )}
          {instance && overview && <Health root={instance.root} request={overview} />}
          <span
            class="connection"
            data-connection={connection}
            role="status"
            title={connectionLabels[connection]}
            aria-label={connectionLabels[connection]}
          >
            <i aria-hidden="true" />
            <span class="visually-hidden">{connectionLabels[connection]}</span>
          </span>
          {connection === "closed" && (
            <button class="reconnect" type="button" title="重新连接" onClick={() => location.reload()}>
              <RotateCw size={13} aria-hidden="true" />
              <span>重新连接</span>
            </button>
          )}
          <a class="control docs-link" href="/docs/" target="_blank" rel="noopener noreferrer">
            文档
          </a>
          <label class="theme-control" title="显示主题">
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
          <button
            class="control quick-jump-trigger"
            type="button"
            aria-label="快速跳转"
            aria-haspopup="dialog"
            title={`快速跳转 (${quickJumpShortcut})`}
            onClick={(event) => openQuickJump(event.currentTarget)}
          >
            <Search size={14} aria-hidden="true" />
            <kbd>{quickJumpShortcut}</kbd>
          </button>
        </div>
      </div>
    </header>
  );
}
