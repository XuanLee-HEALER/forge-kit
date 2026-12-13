import { ChevronRight, Search, ShieldCheck } from "lucide-preact";
import { useEffect, useLayoutEffect, useMemo, useState } from "preact/hooks";
import { taskApi, useResource } from "../client";
import { DataBlock, Empty, ResourceView, State, timestamp } from "../components";
import type { ArtifactText, ArtifactTree, ChainVerification, EventPage } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { type FileFilter, type FileSelection, FileTree } from "../shared/file-tree";
import { MarkdownView } from "../shared/markdown-view";

/** Browse both artifact roots and open only the selected, server-verified file. */
export function SpecRunViewer({ instanceId, taskId, open, revision, target }: ModuleProps) {
  const locate = useMemo<FileSelection | undefined>(
    () =>
      target?.kind === "artifact" && target.path ? { scope: target.scope, path: target.path } : undefined,
    [target],
  );
  const targetFilter = target?.kind === "artifact" ? target.scope : undefined;
  const [selected, setSelected] = useState(locate);
  const [filter, setFilter] = useState<FileFilter>(targetFilter ?? "all");
  useLayoutEffect(() => {
    if (targetFilter) setFilter((current) => (current === "all" ? current : targetFilter));
    if (locate) setSelected(locate);
  }, [targetFilter, locate]);

  const base = open && taskId ? taskApi(instanceId, taskId) : null;
  const tree = useResource<ArtifactTree>(base ? `${base}/artifacts` : null, revision);
  const current = selected && (filter === "all" || selected.scope === filter) ? selected : undefined;
  if (!open) return null;
  return (
    <div class="file-browser">
      <div class="drawer-toolbar" role="group" aria-label="文件来源">
        {fileFilters.map(({ value, label }) => (
          <button
            class="control"
            type="button"
            key={value}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {label}
          </button>
        ))}
      </div>
      <ResourceView {...tree}>
        {(groups) => (
          <div class="file-columns">
            <FileTree
              groups={groups}
              filter={filter}
              selected={current}
              target={locate}
              select={setSelected}
            />
            <div class="file-preview">
              {current && base ? (
                <FilePreview
                  key={JSON.stringify([current.scope, current.path])}
                  base={base}
                  file={current}
                  revision={revision}
                />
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

const fileFilters: ReadonlyArray<{ value: FileFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "spec", label: "规格" },
  { value: "run", label: "运行记录" },
];

function FilePreview({ base, file, revision }: { base: string; file: FileSelection; revision: number }) {
  const preview = useResource<ArtifactText>(`${base}/artifact?${new URLSearchParams(file)}`, revision);
  const [mode, setMode] = useState<"rendered" | "source">("rendered");
  const markdown = /\.m(?:d|arkdown)$/i.test(file.path);
  return (
    <ResourceView {...preview}>
      {(value) => (
        <>
          <div class="file-preview-header">
            <p class="file-path mono">{value.path}</p>
            {markdown && (
              <div class="drawer-toolbar" role="group" aria-label="Markdown 预览模式">
                <button
                  class="control"
                  type="button"
                  aria-pressed={mode === "rendered"}
                  onClick={() => setMode("rendered")}
                >
                  渲染视图
                </button>
                <button
                  class="control"
                  type="button"
                  aria-pressed={mode === "source"}
                  onClick={() => setMode("source")}
                >
                  原文
                </button>
              </div>
            )}
          </div>
          {value.truncated && (
            <p class="warning-note" role="status">
              预览已截断，完整内容请查看本地源文件。
            </p>
          )}
          <MarkdownView text={value.text} mode={markdown ? mode : "source"} />
        </>
      )}
    </ResourceView>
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
