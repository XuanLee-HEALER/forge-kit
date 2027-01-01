import { Search } from "./icons";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { instanceApi, instanceHref, useResource, type SnapshotClient } from "./client";
import type { HomeData, WorkspaceData } from "./telemetry";
import type { ArchivedData } from "./telemetry/types";
import { ResourceView, State } from "./components";
import type { useLive } from "./realtime";
import { type JumpTarget, jumpTargets, matchJumpTargets } from "./jump-targets";
import { canFocus, handlePageKey, useWorkspaceKeys } from "./page-keys";
import { type Navigate, type Route, selectTaskTab } from "./route";
import { TopBar, type TopBarProps } from "./top-bar";

const panelName = "快速跳转";
const listId = "quick-jump-results";
const optionId = (entry: JumpTarget) => `quick-jump-${entry.key}`;

interface JumpSession {
  scope: string;
  trigger: HTMLElement | null;
}

interface QuickJumpProps {
  navbar: TopBarProps;
  route: Route;
  navigate: Navigate;
  client?: SnapshotClient;
  workspace?: WorkspaceData;
  live: ReturnType<typeof useLive>;
}

function JumpOption({
  entry,
  selected,
  choose,
}: {
  entry: JumpTarget;
  selected: boolean;
  choose: (entry: JumpTarget) => void;
}) {
  return (
    <div
      id={optionId(entry)}
      className="quick-jump-option"
      role="option"
      aria-selected={selected}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => choose(entry)}
    >
      <div className="quick-jump-label">
        <strong>{entry.label}</strong>
        {(entry.kind === "task" || (entry.kind === "instance" && entry.id !== entry.label)) && (
          <code>
            {entry.id}
            {entry.kind === "task" && <> · {entry.instanceId}</>}
          </code>
        )}
        {entry.kind === "task" && entry.parentId && (
          <code className="quick-jump-parent" title={entry.parentId}>
            子任务 · 父 {entry.parentId}
          </code>
        )}
      </div>
      {entry.kind === "task" && <State state={entry.status} />}
      {entry.kind === "instance" && entry.current && <span className="state">当前</span>}
      {entry.kind === "instance" && entry.offline && (
        <span className="state" data-state="unavailable">
          离线
        </span>
      )}
    </div>
  );
}

/** One modal session per route binding, using accepted local and global candidates. */
export function QuickJump({ navbar, route, navigate, client, workspace, live }: QuickJumpProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [session, setSession] = useState<JumpSession>();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string>();
  const instanceId = navbar.instanceId;
  const readScope = () => ({
    key: JSON.stringify([route.instanceId, route.taskId, client?.bindingState.version]),
    valid: client?.bindingState.valid,
  });
  const scope = readScope();
  const open = session?.scope === scope.key;
  const home = useResource<HomeData>(open ? "/api/home" : null, live.homeRevision, live.completion("home"));
  const instances = home.resource.state === "ready" ? home.resource.value.instances : undefined;
  const allGroups = useMemo(() => {
    if (!open) return [];
    const tasks = new Map<
      string,
      { instanceId: string; task: import("./contracts").TaskIdentity & { parent_task_id?: string | null } }
    >();
    for (const row of instances ?? [])
      for (const task of row.active_tasks ?? [])
        tasks.set(JSON.stringify([row.id, task.task_id]), { instanceId: row.id, task });
    if (instanceId) {
      for (const task of workspace?.active_tasks ?? [])
        tasks.set(JSON.stringify([instanceId, task.task_id]), { instanceId, task });
      for (const page of client?.observed<ArchivedData>(`${instanceApi(instanceId)}/archived?`) ?? []) {
        for (const task of page.archived_tasks)
          tasks.set(JSON.stringify([instanceId, task.task_id]), {
            instanceId,
            task: { ...task, parent_task_id: task.parent?.task_id },
          });
      }
    }
    return jumpTargets(instanceId, route.taskId, instances, instanceId, [...tasks.values()]);
  }, [open, instanceId, route.taskId, instances, workspace, client]);
  const groups = useMemo(() => matchJumpTargets(allGroups, query), [allGroups, query]);
  const matches = useMemo(() => groups.flatMap(({ entries }) => entries), [groups]);
  const activeIndex = Math.max(
    0,
    matches.findIndex(({ key }) => key === highlight),
  );
  const active = matches[activeIndex];

  const close = () => {
    setSession(undefined);
    if (session?.scope !== readScope().key) return;
    dialog.current?.close();
    const trigger = session?.trigger;
    if (trigger && canFocus(trigger)) trigger.focus({ preventScroll: true });
  };
  const show = (trigger: HTMLElement | null) => {
    if (dialog.current?.open) return;
    setQuery("");
    setHighlight(undefined);
    setSession({ scope: readScope().key, trigger });
  };
  const choose = (entry: JumpTarget) => {
    if (
      !dialog.current?.open ||
      session?.scope !== readScope().key ||
      !matches.some(({ key }) => key === entry.key)
    )
      return;
    close();
    if (entry.kind === "tab") selectTaskTab(route, navigate, entry.id);
    else if (entry.kind === "instance") {
      if (entry.id === route.instanceId && client?.bindingState.valid === false) navbar.retry();
      navigate(instanceHref(entry.id));
    } else navigate(entry.href);
  };

  useLayoutEffect(() => {
    if (!open) {
      // Binding changes remove the modal without returning focus to the previous binding.
      if (session) setSession(undefined);
      return;
    }
    dialog.current?.showModal();
    input.current?.focus();
  }, [session, open]);
  useLayoutEffect(() => {
    if (!open) return;
    setHighlight(active?.key);
    if (active) document.getElementById(optionId(active))?.scrollIntoView({ block: "nearest" });
  }, [open, active]);
  useWorkspaceKeys((event) => {
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      if (!event.repeat) {
        if (dialog.current?.open) close();
        else show(document.activeElement instanceof HTMLElement ? document.activeElement : null);
      }
      return;
    }
    if (!dialog.current?.open) {
      handlePageKey(event, route, navigate, Boolean(instanceId));
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) close();
    } else if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault();
      if (!event.repeat && active) choose(active);
    } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const step = event.key === "ArrowUp" ? -1 : 1;
      const next = matches[(activeIndex + step + matches.length) % matches.length];
      if (next) setHighlight(next.key);
    }
  });

  return (
    <>
      <TopBar {...navbar} openQuickJump={show} />
      {open && (
        <dialog
          ref={dialog}
          className="quick-jump"
          aria-label={panelName}
          // Only the guarded key handler may turn an Escape into a dismissal.
          onCancel={(event) => event.preventDefault()}
          onClick={(event) => {
            if (event.target !== event.currentTarget) return;
            const { top, right, bottom, left } = event.currentTarget.getBoundingClientRect();
            if (
              event.clientX < left ||
              event.clientX > right ||
              event.clientY < top ||
              event.clientY > bottom
            )
              close();
          }}
        >
          <div className="quick-jump-surface">
            <label className="control quick-jump-search">
              <Search size={16} aria-hidden="true" />
              <input
                ref={input}
                type="text"
                role="combobox"
                aria-label="搜索快速跳转"
                aria-controls={listId}
                aria-expanded={matches.length > 0}
                aria-autocomplete="list"
                aria-activedescendant={active ? optionId(active) : undefined}
                placeholder="搜索工作台、任务或页面"
                value={query}
                onChange={(event) => {
                  setQuery(event.currentTarget.value);
                  setHighlight(undefined);
                }}
              />
            </label>
            <div className="quick-jump-list" id={listId} role="listbox" aria-label="快速跳转结果">
              {groups.map(({ label, entries }) => (
                <div key={label} role="group" aria-label={label}>
                  <div className="quick-jump-group-label" aria-hidden="true">
                    {label}
                  </div>
                  {entries.map((entry) => (
                    <JumpOption
                      key={entry.key}
                      entry={entry}
                      selected={entry.key === active?.key}
                      choose={choose}
                    />
                  ))}
                </div>
              ))}
            </div>
            <ResourceView {...home}>
              {() =>
                matches.length === 0 && (
                  <p className="quick-jump-empty" role="status">
                    没有匹配的结果。
                  </p>
                )
              }
            </ResourceView>
            <footer className="quick-jump-hint">1–5 切标签 · / 聚焦搜索 · Esc 关闭</footer>
          </div>
        </dialog>
      )}
    </>
  );
}
