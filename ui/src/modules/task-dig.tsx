import { ChevronRight, File, Folder, Search, ShieldCheck } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { taskApi, useResource } from "../client";
import { DataBlock, Empty, ResourceView, State, timestamp } from "../components";
import type {
  ArtifactNode,
  ArtifactScope,
  ArtifactText,
  ArtifactTree,
  ChainVerification,
  EventPage,
} from "../contracts";
import type { ModuleProps } from "../registry/types";

type FileSelection = { scope: ArtifactScope; path: string };

function FolderTree({
  nodes,
  scope,
  selected,
  select,
}: {
  nodes: ArtifactNode[];
  scope: ArtifactScope;
  selected?: FileSelection;
  select: (file: FileSelection) => void;
}) {
  return (
    <ul class="file-tree">
      {nodes.map((node) => (
        <li key={node.path}>
          {node.kind === "directory" ? (
            <details open={selected?.scope === scope && selected.path.startsWith(`${node.path}/`)}>
              <summary>
                <Folder size={16} />
                {node.name}
              </summary>
              <FolderTree nodes={node.children ?? []} scope={scope} selected={selected} select={select} />
            </details>
          ) : (
            <button
              class="file-node"
              type="button"
              aria-pressed={selected?.scope === scope && selected.path === node.path}
              onClick={() => select({ scope, path: node.path })}
            >
              <File size={16} />
              {node.name}
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function SpecRunViewer({ instanceId, taskId, open, revision, target }: ModuleProps) {
  const [selected, setSelected] = useState<FileSelection | undefined>(
    target?.kind === "artifact" && target.path ? { scope: target.scope, path: target.path } : undefined,
  );
  const [scope, setScope] = useState<ArtifactScope>(target?.kind === "artifact" ? target.scope : "spec");
  useEffect(() => {
    if (target?.kind === "artifact") {
      setScope(target.scope);
      if (target.path) setSelected({ scope: target.scope, path: target.path });
    }
  }, [target]);

  const base = open && taskId ? taskApi(instanceId, taskId) : null;
  const tree = useResource<ArtifactTree>(base ? `${base}/artifacts` : null, revision);
  const current = selected?.scope === scope ? selected : undefined;
  const fileUrl = base && current ? `${base}/artifact?${new URLSearchParams(current)}` : null;
  const file = useResource<ArtifactText>(fileUrl, revision);
  if (!open) return null;
  return (
    <div class="file-browser">
      <div class="drawer-toolbar" role="group" aria-label="文件来源">
        <button
          class="control"
          type="button"
          aria-pressed={scope === "spec"}
          onClick={() => setScope("spec")}
        >
          规格
        </button>
        <button class="control" type="button" aria-pressed={scope === "run"} onClick={() => setScope("run")}>
          运行记录
        </button>
      </div>
      <ResourceView {...tree}>
        {(groups) => (
          <div class="file-columns">
            <nav aria-label="任务文件">
              {groups[scope].length > 0 ? (
                <FolderTree nodes={groups[scope]} scope={scope} selected={current} select={setSelected} />
              ) : (
                <Empty>这一组没有可浏览的文件。</Empty>
              )}
            </nav>
            <div class="file-preview">
              {current ? (
                <ResourceView {...file}>
                  {(value) => (
                    <>
                      <p class="file-path mono">{value.path}</p>
                      {value.truncated && (
                        <p class="warning-note" role="status">
                          预览已截断，完整内容请查看本地源文件。
                        </p>
                      )}
                      <pre class="data-block">{value.text}</pre>
                    </>
                  )}
                </ResourceView>
              ) : (
                <Empty>选择一个文件查看内容。</Empty>
              )}
            </div>
          </div>
        )}
      </ResourceView>
    </div>
  );
}

export function LedgerEventsDrawer({
  instanceId,
  taskId,
  open,
  revision,
  connectionRevision,
  target,
}: ModuleProps) {
  const selectedSeq = target?.kind === "event" ? target.seq : undefined;
  const [focused, setFocused] = useState(selectedSeq);
  const [terms, setTerms] = useState({ q: "", type: "" });
  const [filters, setFilters] = useState(terms);
  const [pages, setPages] = useState<Array<string | number>>([]);
  const [check, setCheck] = useState<{ revision: number; connectionRevision?: number; attempt: number }>();
  useEffect(() => {
    if (selectedSeq != null) {
      setFocused(selectedSeq);
      setPages([]);
    }
  }, [selectedSeq]);

  const base = open && taskId ? taskApi(instanceId, taskId) : null;
  const parameters = new URLSearchParams({ limit: focused == null ? "50" : "1" });
  const cursor = focused == null ? pages.at(-1) : focused + 1;
  if (cursor != null) parameters.set("cursor", String(cursor));
  if (focused == null && filters.q) parameters.set("q", filters.q);
  if (focused == null && filters.type) parameters.set("type", filters.type);
  const events = useResource<EventPage>(base ? `${base}/events?${parameters}` : null, revision);
  const showChain = check?.revision === revision && check.connectionRevision === connectionRevision;
  const chain = useResource<ChainVerification>(
    base && showChain ? `${base}/verify-chain` : null,
    check?.attempt,
  );
  if (!open) return null;
  return (
    <div class="event-browser">
      <form
        class="drawer-toolbar event-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ q: terms.q.trim(), type: terms.type.trim() });
          setPages([]);
          setFocused(undefined);
        }}
      >
        <label class="control search">
          <Search size={16} />
          <input
            type="search"
            placeholder="全文搜索"
            aria-label="事件全文搜索"
            value={terms.q}
            onInput={(event) => setTerms({ ...terms, q: event.currentTarget.value })}
          />
        </label>
        <label class="control">
          <input
            type="text"
            placeholder="精确事件类型"
            aria-label="事件类型"
            class="mono"
            value={terms.type}
            onInput={(event) => setTerms({ ...terms, type: event.currentTarget.value })}
          />
        </label>
        <button class="control" type="submit">
          筛选
        </button>
        <button
          class="control chain-trigger"
          type="button"
          onClick={() =>
            setCheck((previous) => ({ revision, connectionRevision, attempt: (previous?.attempt ?? 0) + 1 }))
          }
        >
          <ShieldCheck size={16} />
          验证链完整性
        </button>
      </form>
      {showChain && (
        <ResourceView {...chain}>
          {(value) => (
            <div class="chain-result" role="status">
              <State state={value.ok ? "pass" : "fail"} /> 核验了 {value.checked_tasks} 个任务、
              {value.checked_events} 条事件
              {value.errors.length > 0 && <DataBlock value={value.errors} />}
            </div>
          )}
        </ResourceView>
      )}
      {focused != null && (
        <div class="drawer-toolbar">
          <strong class="mono">事件 #{focused}</strong>
          <button class="control" type="button" onClick={() => setFocused(undefined)}>
            查看全部事件
          </button>
        </div>
      )}
      <ResourceView {...events}>
        {(page) => {
          const rows = focused == null ? page.events : page.events.filter((event) => event.seq === focused);
          const next = focused == null ? page.next_cursor : null;
          return (
            <>
              {rows.length === 0 ? (
                <Empty>没有匹配的事件。</Empty>
              ) : (
                <ol class="event-list">
                  {rows.map((event) => (
                    <li key={event.seq}>
                      <details open={focused === event.seq}>
                        <summary>
                          <ChevronRight size={16} />
                          <code>#{event.seq}</code>
                          <code>{event.event_type}</code>
                          {event.status && <State state={event.status} />}
                          <time>{timestamp(event.ts)}</time>
                        </summary>
                        <DataBlock value={event} />
                      </details>
                    </li>
                  ))}
                </ol>
              )}
              {focused == null && (next != null || pages.length > 0) && (
                <nav class="drawer-toolbar" aria-label="事件分页">
                  <button
                    class="control"
                    type="button"
                    disabled={pages.length === 0}
                    onClick={() => setPages(pages.slice(0, -1))}
                  >
                    上一页
                  </button>
                  <span class="mono">第 {pages.length + 1} 页</span>
                  <button
                    class="control"
                    type="button"
                    disabled={next == null}
                    onClick={() => {
                      if (next != null) setPages([...pages, next]);
                    }}
                  >
                    下一页
                  </button>
                </nav>
              )}
            </>
          );
        }}
      </ResourceView>
    </div>
  );
}
