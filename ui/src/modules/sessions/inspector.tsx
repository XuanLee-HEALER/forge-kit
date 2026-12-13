import { RotateCw, Search } from "lucide-preact";
import { useLayoutEffect, useState } from "preact/hooks";
import { taskApi, useResource } from "../../client";
import { Empty, ResourceView } from "../../components";
import type { RawPage, SessionList, SessionNode, StructuredPage, TranscriptKind } from "../../contracts";
import type { ModuleProps } from "../../registry/types";
import { SessionWarnings, useSessionList } from "./list";
import { RawRecords, StructuredRecords } from "./records";

type TranscriptView = "structured" | "raw";

const filters: ReadonlyArray<{ id: TranscriptKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "messages", label: "对话" },
  { id: "tools", label: "工具" },
  { id: "errors", label: "异常" },
];

interface Inspection {
  sessionId?: string;
  view: TranscriptView;
  kind: TranscriptKind;
  q: string;
  pages: string[];
}

function SessionPicker({
  sessions,
  active,
  choose,
}: {
  sessions: SessionNode[];
  active?: SessionNode;
  choose: (id: string) => void;
}) {
  return (
    <label class="transcript-session-select">
      <span>会话</span>
      <select
        class="control mono"
        value={active?.session_id ?? ""}
        onChange={(event) => choose(event.currentTarget.value)}
      >
        {!active && (
          <option value="" disabled>
            选择会话
          </option>
        )}
        {sessions.map((session) => (
          <option value={session.session_id} key={session.session_id}>
            {session.role ?? "角色未知"} · {session.session_id}
          </option>
        ))}
      </select>
    </label>
  );
}

function TranscriptContent({ page, query }: { page: StructuredPage | RawPage; query: Inspection }) {
  const filtered = query.q.trim() || (query.view === "structured" && query.kind !== "all");
  const structured = "warnings" in page ? page : null;
  return (
    <>
      {structured && <SessionWarnings warnings={structured.warnings} />}
      {structured && structured.total_encrypted > 0 && (
        <p class="warning-note">当前会话有 {structured.total_encrypted} 条加密记录，已隐藏密文。</p>
      )}
      {page.items.length === 0 ? (
        <Empty>{filtered ? "没有匹配的记录。" : "此会话没有可查看的转录。"}</Empty>
      ) : structured ? (
        <StructuredRecords items={structured.items} />
      ) : (
        <RawRecords items={(page as RawPage).items} />
      )}
    </>
  );
}

function TranscriptPager({
  pages,
  next,
  setPages,
}: {
  pages: string[];
  next: string | null;
  setPages: (pages: string[]) => void;
}) {
  return (
    <nav class="drawer-toolbar transcript-pager" aria-label="转录分页">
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
        disabled={next === null}
        onClick={() => next && setPages([...pages, next])}
      >
        下一页
      </button>
      {next === null && <span class="muted">没有下一页。</span>}
    </nav>
  );
}

function transcriptPath(base: string, session: SessionNode, query: Inspection): string {
  const params = new URLSearchParams({ view: query.view });
  if (query.view === "structured" && query.kind !== "all") params.set("kind", query.kind);
  if (query.q.trim()) params.set("q", query.q);
  const cursor = query.pages.at(-1);
  if (cursor) params.set("cursor", cursor);
  return `${base}/sessions/${encodeURIComponent(session.session_id)}/transcript?${params}`;
}

function SessionBrowser({
  base,
  sessions,
  targetId,
  revision,
}: {
  base: string;
  sessions?: SessionList;
  targetId?: string;
  revision: number;
}) {
  const [query, setQuery] = useState<Inspection>({
    sessionId: targetId,
    view: "structured",
    kind: "all",
    q: "",
    pages: [],
  });
  const [search, setSearch] = useState("");
  const active = query.sessionId
    ? sessions?.sessions.find((session) => session.session_id === query.sessionId)
    : sessions?.sessions[0];
  useLayoutEffect(() => {
    if (!query.sessionId && active) setQuery((current) => ({ ...current, sessionId: active.session_id }));
  }, [query.sessionId, active]);
  const change = (patch: Partial<Inspection>) => setQuery((current) => ({ ...current, pages: [], ...patch }));
  const request = useResource<StructuredPage | RawPage>(
    active ? transcriptPath(base, active, query) : null,
    revision,
  );
  if (!sessions) return null;

  return (
    <div class="session-inspector">
      {sessions.sessions.length === 0 ? (
        <>
          <SessionWarnings warnings={sessions.warnings} />
          <Empty>没有可用的会话。</Empty>
        </>
      ) : (
        <SessionPicker
          sessions={sessions.sessions}
          active={active}
          choose={(sessionId) => change({ sessionId })}
        />
      )}
      {!active && query.sessionId && <Empty>此会话已不可用。</Empty>}
      {active && (
        <>
          <div class="drawer-toolbar" role="group" aria-label="转录视图">
            <button
              type="button"
              class="control"
              aria-pressed={query.view === "structured"}
              onClick={() => change({ view: "structured" })}
            >
              结构化视图
            </button>
            <button
              type="button"
              class="control"
              aria-pressed={query.view === "raw"}
              onClick={() => change({ view: "raw" })}
            >
              Raw JSONL
            </button>
          </div>
          <form
            class="drawer-toolbar"
            onSubmit={(event) => {
              event.preventDefault();
              change({ q: search });
            }}
          >
            <label class="control search">
              <Search size={16} aria-hidden="true" />
              <input
                type="search"
                aria-label="搜索转录"
                placeholder="搜索转录"
                value={search}
                onInput={(event) => setSearch(event.currentTarget.value)}
              />
            </label>
            <button class="control" type="submit">
              搜索
            </button>
          </form>
          {query.view === "structured" && (
            <div class="drawer-toolbar" role="group" aria-label="结构化转录筛选">
              {filters.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  class="control"
                  aria-pressed={query.kind === id}
                  onClick={() => change({ kind: id })}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          {request.resource.state === "failed" &&
          request.resource.error.code === "transcript_cursor_invalid" ? (
            <div class="failure" role="alert">
              <span>转录分页已失效，请从首页重新加载。</span>
              <button
                class="control"
                type="button"
                onClick={() => (query.pages.length ? change({}) : request.retry())}
              >
                <RotateCw size={14} aria-hidden="true" />
                从首页重新加载
              </button>
            </div>
          ) : (
            <ResourceView {...request}>
              {(page) => (
                <>
                  <TranscriptContent page={page} query={query} />
                  <TranscriptPager
                    pages={query.pages}
                    next={page.next_cursor}
                    setPages={(pages) => change({ pages })}
                  />
                </>
              )}
            </ResourceView>
          )}
        </>
      )}
    </div>
  );
}

/** Fetch transcript pages only while the drawer has an active member of this task selected. */
export function SessionInspector({
  instanceId,
  taskId,
  open,
  revision,
  sessionRevision,
  connectionRevision,
  target,
}: ModuleProps) {
  const request = useSessionList(instanceId, open ? taskId : undefined, sessionRevision ?? revision);
  if (!open || !taskId) return null;
  const targetId = target?.kind === "session" ? target.sessionId : undefined;
  return (
    <>
      {request.resource.state !== "ready" && <ResourceView {...request}>{() => null}</ResourceView>}
      <SessionBrowser
        key={targetId}
        base={taskApi(instanceId, taskId)}
        sessions={request.resource.state === "ready" ? request.resource.value : undefined}
        targetId={targetId}
        revision={revision + (connectionRevision ?? 0)}
      />
    </>
  );
}
