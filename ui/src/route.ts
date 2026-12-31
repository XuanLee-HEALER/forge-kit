import { useCallback, useEffect, useState } from "react";
import { taskHref } from "./client";
import type { StageId } from "./contracts";
import { type DigTarget, type TaskTab, taskTabs } from "./registry/types";

export type TaskTarget = DigTarget | { kind: "gate"; stage: StageId };

export interface Route {
  instanceId?: string;
  taskId?: string;
  cost?: boolean;
  tab: TaskTab;
  target?: TaskTarget;
}

export type Navigate = (href: string, replace?: boolean, target?: TaskTarget) => void;

/** Navigate within the task and retain its detail target only when reselecting its current tab. */
export function selectTaskTab(route: Route, navigate: Navigate, tab: TaskTab): void {
  if (!route.instanceId || !route.taskId) return;
  navigate(
    taskTabHref(route.instanceId, route.taskId, tab),
    false,
    tab === route.tab ? route.target : undefined,
  );
}

/** Build the same encoded task-tab deep link for tab selection and detail targets. */
export function taskTabHref(instanceId: string, taskId: string, tab: TaskTab): string {
  return `${taskHref(instanceId, taskId)}?tab=${tab}`;
}

function readRoute(target?: TaskTarget): Route {
  const match = /^\/w\/([^/]+)(?:\/tasks\/([^/]+)|(\/cost))?\/?$/.exec(location.pathname);
  try {
    if (!match) return { tab: "overview" };
    const tab = match[2] ? new URLSearchParams(location.search).get("tab") : null;
    return {
      instanceId: decodeURIComponent(match[1]),
      taskId: match[2] ? decodeURIComponent(match[2]) : undefined,
      cost: Boolean(match[3]),
      tab: tab && Object.hasOwn(taskTabs, tab) ? (tab as TaskTab) : "overview",
      target,
    };
  } catch {
    return { tab: "overview" };
  }
}

/** Restore the tab from the URL. Per-navigation detail targets live only in the current page. */
export function useRoute() {
  const [route, setRoute] = useState(() => readRoute());
  const navigate = useCallback((href: string, replace = false, target?: TaskTarget) => {
    if (href !== location.pathname + location.search) {
      if (replace) history.replaceState(null, "", href);
      else history.pushState(null, "", href);
    }
    setRoute(readRoute(target));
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
      if (
        !link ||
        link.origin !== location.origin ||
        (link.pathname !== "/" && !link.pathname.startsWith("/w/")) ||
        link.target ||
        link.hash
      )
        return;
      event.preventDefault();
      navigate(link.pathname + link.search);
    };
    window.addEventListener("popstate", onPop);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);
  const clearTarget = useCallback(() => setRoute((current) => ({ ...current, target: undefined })), []);
  return { route, navigate, clearTarget };
}
