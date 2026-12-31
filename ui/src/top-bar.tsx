import { useEffect, useState } from "react";
import { costHref, instanceHref, taskHref } from "./client";
import { timestamp } from "./components";
import { Blocks, Monitor, RotateCw, Search } from "./icons";
import type { Connection } from "./realtime";
import { Button } from "./components/ui/button";

type Theme = "light" | "dark";
export type Freshness = { stale: boolean; refreshing: boolean; refreshed_at: string | null };
const connectionLabels: Record<Connection, string> = {
  connected: "实时连接",
  connecting: "正在连接",
  reconnecting: "连接中断，正在重连",
  closed: "连接已断开",
};

/** Use light by default and retain the explicit preference when storage is available. */
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(() => {
    try {
      return localStorage.getItem("forge-ui-theme") === "dark" ? "dark" : "light";
    } catch {
      return "light";
    }
  });
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("forge-ui-theme", theme);
    } catch {
      // A blocked browser store still permits theme changes for this page.
    }
  }, [theme]);
  return { theme, setTheme };
}

export interface TopBarProps {
  instanceId?: string;
  instanceName?: string;
  taskId?: string;
  taskTitle?: string;
  isCost: boolean;
  connection: Connection;
  theme: Theme;
  setTheme: (theme: Theme) => void;
  freshness?: Freshness[];
  updateFailed?: boolean;
  pending?: boolean;
  retry: () => void;
}

export function TopBar({
  instanceId,
  instanceName,
  taskId,
  taskTitle,
  isCost,
  connection,
  theme,
  setTheme,
  freshness,
  updateFailed,
  pending,
  retry,
  openQuickJump,
}: TopBarProps & { openQuickJump: (trigger: HTMLButtonElement) => void }) {
  return (
    <header className="masthead">
      <div className="masthead-inner">
        <div className="header-navigation">
          <a className="wordmark" href="/" aria-label="Forge Observatory">
            <span className="brand-icon">
              <Blocks size={19} />
            </span>
            <span className="wordmark-label">
              Forge <strong>Observatory</strong>
            </span>
          </a>
          <nav className="breadcrumbs" aria-label="工作台路径">
            <a href="/" aria-current={!instanceId ? "page" : undefined}>
              工作台
            </a>
            {instanceId && (
              <>
                <span aria-hidden="true">/</span>
                <a href={instanceHref(instanceId)} aria-current={!taskId && !isCost ? "page" : undefined}>
                  {instanceName || instanceId}
                </a>
              </>
            )}
            {instanceId && taskId && (
              <>
                <span aria-hidden="true">/</span>
                <a href={taskHref(instanceId, taskId)} aria-current="page">
                  {taskTitle || taskId}
                </a>
              </>
            )}
          </nav>
          {instanceId && (
            <nav className="instance-links">
              <a href={costHref(instanceId)} aria-current={isCost ? "page" : undefined}>
                成本与返工
              </a>
            </nav>
          )}
        </div>
        <div className="header-controls">
          <span
            className="connection"
            data-connection={connection}
            role="status"
            title={connectionLabels[connection]}
            aria-label={connectionLabels[connection]}
          >
            <i aria-hidden="true" />
            <span>{connectionLabels[connection]}</span>
          </span>
          <span
            className="freshness-status"
            data-state={
              updateFailed
                ? "error"
                : pending || freshness?.some((item) => item.refreshing)
                  ? "refreshing"
                  : freshness?.some((item) => item.stale)
                    ? "stale"
                    : undefined
            }
            role="status"
          >
            {updateFailed
              ? "更新失败"
              : pending || freshness?.some((item) => item.refreshing)
                ? "正在刷新"
                : freshness?.some((item) => item.stale)
                  ? "待刷新"
                  : freshness?.length
                    ? freshness.every((item) => item.refreshed_at)
                      ? timestamp(freshness.map((item) => item.refreshed_at).sort()[0])
                      : "尚未刷新"
                    : "刷新状态未知"}
          </span>
          <Button title="重新读取" aria-label="重新读取" onClick={retry}>
            <RotateCw size={14} />
          </Button>
          {connection === "closed" && <Button onClick={() => location.reload()}>重新连接</Button>}
          <a className="control docs-link" href="/docs/" target="_blank" rel="noopener noreferrer">
            文档
          </a>
          <Button
            className="theme-toggle"
            aria-label="显示主题"
            aria-pressed={theme === "dark"}
            title={theme === "light" ? "切换深色" : "切换浅色"}
            onClick={() => setTheme(theme === "light" ? "dark" : "light")}
          >
            <Monitor size={16} />
            {theme === "light" ? "浅色" : "深色"}
          </Button>
          <Button
            className="quick-jump-trigger"
            aria-label="快速跳转"
            onClick={(event) => openQuickJump(event.currentTarget)}
          >
            <Search size={16} />
            <span>快速跳转</span>
            <kbd>{/Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) ? "⌘K" : "Ctrl+K"}</kbd>
          </Button>
        </div>
      </div>
    </header>
  );
}
