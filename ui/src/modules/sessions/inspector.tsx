import { RotateCw, Search } from "lucide-preact";
import { useState } from "preact/hooks";
import { useResource } from "../../client";
import { Empty, ResourceView } from "../../components";
import type { RawPage, SessionNode, StructuredPage, TranscriptKind } from "../../contracts";
import { SessionWarnings } from "./list";
import { RawRecords, StructuredRecords } from "./records";

type TranscriptView = "structured" | "raw";

const filters: ReadonlyArray<{ id: TranscriptKind; label: string }> = [
  { id: "all", label: "全部" },
  { id: "messages", label: "对话" },
  { id: "tools", label: "工具" },
  { id: "errors", label: "异常" },
];

export interface TranscriptPreferences {
  view: TranscriptView;
  kind: TranscriptKind;
  q: string;
  search: string;
}

function TranscriptContent({
  page,
  query,
}: {
  page: StructuredPage | RawPage;
  query: TranscriptPreferences;
}) {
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

function transcriptPath(
  base: string,
  session: SessionNode,
  query: TranscriptPreferences,
  cursor?: string,
): string {
  const params = new URLSearchParams({ view: query.view });
  if (query.view === "structured" && query.kind !== "all") params.set("kind", query.kind);
  if (query.q.trim()) params.set("q", query.q);
  if (cursor) params.set("cursor", cursor);
  return `${base}/sessions/${encodeURIComponent(session.session_id)}/transcript?${params}`;
}

/** Apply the task's transcript preferences and keep the cursor stack local to the selected session. */
export function SessionInspector({
  base,
  active,
  revision,
  preferences: query,
  updatePreferences,
}: {
  base: string;
  active: SessionNode;
  revision: number;
  preferences: TranscriptPreferences;
  updatePreferences: (patch: Partial<TranscriptPreferences>) => void;
}) {
  const [pages, setPages] = useState<string[]>([]);
  const change = (patch: Partial<TranscriptPreferences>) => {
    setPages([]);
    updatePreferences(patch);
  };
  const request = useResource<StructuredPage | RawPage>(
    transcriptPath(base, active, query, pages.at(-1)),
    revision,
  );

  return (
    <div class="session-inspector">
      <p class="transcript-session-select">
        会话 <code>{active.session_id}</code>
      </p>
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
          change({ q: query.search });
        }}
      >
        <label class="control search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            data-main-search
            aria-label="搜索转录"
            placeholder="搜索转录"
            value={query.search}
            onInput={(event) => updatePreferences({ search: event.currentTarget.value })}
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
      {request.resource.state === "failed" && request.resource.error.code === "transcript_cursor_invalid" ? (
        <div class="failure" role="alert">
          <span>转录分页已失效，请从首页重新加载。</span>
          <button
            class="control"
            type="button"
            onClick={() => (pages.length ? setPages([]) : request.retry())}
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
              <TranscriptPager pages={pages} next={page.next_cursor} setPages={setPages} />
            </>
          )}
        </ResourceView>
      )}
    </div>
  );
}
