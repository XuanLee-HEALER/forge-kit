import { useLayoutEffect, useRef } from "react";
import { taskTabOrder } from "./registry/types";
import { type Navigate, type Route, selectTaskTab } from "./route";

const editingSelector = "input, textarea, select, [contenteditable]";

/** Dispatch workspace keys while guarding IME input and repeats of a consumed Enter press. */
export function useWorkspaceKeys(onKeyDown: (event: KeyboardEvent) => void) {
  const handle = useRef(onKeyDown);
  useLayoutEffect(() => {
    handle.current = onKeyDown;
  }, [onKeyDown]);
  useLayoutEffect(() => {
    let composing = false;
    let compositionEnd: number | undefined;
    const consumedEnter = new Set<string>();
    const startComposition = () => {
      composing = true;
      window.clearTimeout(compositionEnd);
    };
    const endComposition = () => {
      compositionEnd = window.setTimeout(() => {
        composing = false;
      }, 0);
    };
    const releaseEnter = (event: KeyboardEvent) => {
      if (event.key === "Enter") consumedEnter.delete(event.code);
    };
    const dispatch = (event: KeyboardEvent) => {
      if (!event.repeat) releaseEnter(event);
      if (event.defaultPrevented || composing || event.isComposing || event.key === "Process") return;
      const enter = event.key === "Enter";
      if (enter && consumedEnter.has(event.code)) {
        event.preventDefault();
        return;
      }
      handle.current(event);
      // The modal can restore focus to a native input or button before Enter is released.
      if (enter && !event.repeat && event.defaultPrevented) consumedEnter.add(event.code);
    };
    document.addEventListener("compositionstart", startComposition);
    document.addEventListener("compositionend", endComposition);
    document.addEventListener("keydown", dispatch);
    document.addEventListener("keyup", releaseEnter, true);
    return () => {
      document.removeEventListener("compositionstart", startComposition);
      document.removeEventListener("compositionend", endComposition);
      document.removeEventListener("keydown", dispatch);
      document.removeEventListener("keyup", releaseEnter, true);
      window.clearTimeout(compositionEnd);
    };
  }, []);
}

/** Check the rendered focus target, including content hidden by disclosure controls or an inert ancestor. */
export function canFocus(element: HTMLElement): boolean {
  if (
    !element.isConnected ||
    element.matches(":disabled") ||
    element.closest("[hidden], [inert]") ||
    !element.getClientRects().length ||
    getComputedStyle(element).visibility !== "visible"
  )
    return false;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (
      parent instanceof HTMLDetailsElement &&
      !parent.open &&
      !parent.querySelector(":scope > summary")?.contains(element)
    )
      return false;
  }
  return true;
}

/** Apply only single-key commands available in the current page, preserving normal editing. */
export function handlePageKey(event: KeyboardEvent, route: Route, navigate: Navigate, hasWorkspace: boolean) {
  if (
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    (event.target instanceof Element && event.target.closest(editingSelector))
  )
    return;

  if (event.key === "/") {
    const searches = document.querySelectorAll<HTMLInputElement>(".workspace input[data-main-search]");
    for (const search of searches) {
      if (search.type === "hidden" || !canFocus(search)) continue;
      search.focus();
      if (document.activeElement === search) {
        event.preventDefault();
        return;
      }
    }
  } else if (event.key === "Escape" && !event.repeat) {
    const blueprint = document.querySelector<HTMLButtonElement>(
      '.telemetry-disclosure[data-panel="blueprint"][aria-expanded="true"]',
    );
    if (!blueprint) return;
    event.preventDefault();
    blueprint.click();
    blueprint.focus();
  } else if (hasWorkspace && route.taskId && /^[1-5]$/.test(event.key)) {
    event.preventDefault();
    selectTaskTab(route, navigate, taskTabOrder[Number(event.key) - 1]);
  }
}
