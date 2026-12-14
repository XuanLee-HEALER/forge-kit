import { Search } from "lucide-preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { SnapshotClient } from "./client";
import { State } from "./components";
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
  binding?: string;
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
      class="quick-jump-option"
      role="option"
      aria-selected={selected}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => choose(entry)}
    >
      <div class="quick-jump-label">
        <strong>{entry.label}</strong>
        {(entry.kind === "task" || (entry.kind === "instance" && entry.id !== entry.label)) && (
          <code>{entry.id}</code>
        )}
        {entry.kind === "task" && entry.parentId && (
          <code class="quick-jump-parent" title={entry.parentId}>
            子任务 · 父 {entry.parentId}
          </code>
        )}
      </div>
      {entry.kind === "task" && <State state={entry.status} />}
      {entry.kind === "instance" && entry.current && <span class="state">当前</span>}
      {entry.kind === "instance" && entry.offline && (
        <span class="state" data-state="unavailable">
          离线
        </span>
      )}
    </div>
  );
}

/** One modal session per instance binding, using the same local overview that feeds Doctor. */
export function QuickJump({ navbar, route, navigate, client, binding }: QuickJumpProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const [session, setSession] = useState<JumpSession>();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string>();
  const { instance, instances } = navbar;

  const readScope = () => {
    const state = client?.bindingState;
    const valid = state?.valid === true && instance?.online === true && Boolean(binding);
    return { key: JSON.stringify([route.instanceId, instance?.root, binding, state?.version, valid]), valid };
  };

  const scope = readScope();
  const open = session?.scope === scope.key;
  const overview = navbar.overview?.resource;
  const snapshot =
    scope.valid &&
    overview?.state === "ready" &&
    overview.binding === binding &&
    overview.value.instance.id === instance?.id &&
    overview.value.instance.root === instance?.root
      ? overview.value
      : undefined;
  const instanceId = scope.valid ? instance?.id : undefined;
  const allGroups = useMemo(
    () => (open ? jumpTargets(instanceId, route.taskId, snapshot, instances, instance?.id) : []),
    [open, instanceId, route.taskId, snapshot, instances, instance?.id],
  );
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
    else if (entry.kind === "instance") navbar.selectInstance(entry.id);
    else navigate(entry.href);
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
      handlePageKey(event, route, navigate, Boolean(instance));
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      if (!event.repeat) close();
    } else if (event.key === "Enter") {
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
          class="quick-jump"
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
          <div class="quick-jump-surface">
            <label class="control quick-jump-search">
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
                onInput={(event) => {
                  setQuery(event.currentTarget.value);
                  setHighlight(undefined);
                }}
              />
            </label>
            <div class="quick-jump-list" id={listId} role="listbox" aria-label="快速跳转结果">
              {groups.map(({ label, entries }) => (
                <div key={label} role="group" aria-label={label}>
                  <div class="quick-jump-group-label" aria-hidden="true">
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
            {matches.length === 0 && (
              <p class="quick-jump-empty" role="status">
                没有匹配的结果。
              </p>
            )}
            <footer class="quick-jump-hint">1–5 切标签 · / 聚焦搜索 · Esc 关闭</footer>
          </div>
        </dialog>
      )}
    </>
  );
}
