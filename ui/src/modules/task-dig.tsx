import { InteractionDetails, useInteractionPosition, useInteractionState } from "../interaction-state";
import { ChevronRight, Search, ShieldCheck } from "../icons";
import { useContext, useMemo, useState } from "react";
import { type Resource, SnapshotContext, taskApi, useResource } from "../client";
import { DataBlock, Empty, ResourceView, State, timestamp } from "../components";
import type { ArtifactPreview, ArtifactTree, ChainVerification, EventPage } from "../contracts";
import type { DigTarget, ModuleProps } from "../registry/types";
import { type FileFilter, type FileSelection, FileTree } from "../shared/file-tree";
import { MarkdownView } from "../shared/markdown-view";
import { ArtifactImagePreview } from "./artifact-image";

type ArtifactTarget = Extract<DigTarget, { kind: "artifact" }>;

/** Follow the tree a segment at a time and accept only an exact file in the requested scope. */
function containsFile(groups: ArtifactTree, { scope, path }: FileSelection) {
  let level = groups[scope];
  let partial = "";
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    partial = partial ? `${partial}/${segment}` : segment;
    const node = level.find((entry) => entry.path === partial);
    if (!node) return false;
    if (index === segments.length - 1) return node.kind === "file";
    level = node.children ?? [];
  }
  return false;
}

function ArtifactBrowser({
  base,
  revision,
  target,
}: {
  base: string;
  revision: number;
  target?: ArtifactTarget;
}) {
  const [filter, setFilter] = useInteractionState<FileFilter>("artifact.filter", target?.scope ?? "all");
  const [selection, select] = useInteractionState<{ file: FileSelection; attempt: number }>(
    "artifact.selection",
  );
  const tree = useResource<ArtifactTree>(`${base}/artifacts`, revision);
  const groups = tree.resource.state === "ready" ? tree.resource.value : undefined;
  const targetScope = target?.scope;
  const targetPath =
    target?.path ??
    (targetScope === "spec" && groups
      ? ["ssot.md", "scope.md"].find((path) => containsFile(groups, { scope: "spec", path }))
      : undefined);
  const locate = useMemo<FileSelection | undefined>(
    () => (targetScope && targetPath !== undefined ? { scope: targetScope, path: targetPath } : undefined),
    [targetScope, targetPath],
  );
  const desired = selection?.file ?? locate;
  const visible = desired && (filter === "all" || desired.scope === filter) ? desired : undefined;
  const current = visible && groups && containsFile(groups, visible) ? visible : undefined;

  return (
    <div className="file-browser">
      <div className="drawer-toolbar" role="group" aria-label="文件来源">
        {fileFilters.map(({ value, label }) => (
          <button
            className="control"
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
          <div className="file-columns">
            <FileTree
              groups={groups}
              filter={filter}
              selected={current}
              target={locate}
              select={(file) => select((previous) => ({ file, attempt: (previous?.attempt ?? 0) + 1 }))}
            />
            <div className="file-preview">
              {current ? (
                <FilePreview
                  key={JSON.stringify([current.scope, current.path])}
                  base={base}
                  file={current}
                  revision={revision + (selection?.attempt ?? 0)}
                />
              ) : (
                <Empty>
                  {visible ? `找不到文件 ${visible.path}。请选择其他文件。` : "选择一个文件查看内容。"}
                </Empty>
              )}
            </div>
          </div>
        )}
      </ResourceView>
    </div>
  );
}

/** Browse the active artifact tree and open only a selected file present in that scope. */
export function SpecRunViewer({ instanceId, taskId, open, revision, target }: ModuleProps) {
  const artifactTarget = target?.kind === "artifact" ? target : undefined;
  const [jump, setJump] = useInteractionState("artifact.jump", { target: artifactTarget, version: 0 });
  const version = jump.target === artifactTarget ? jump.version : jump.version + 1;
  if (jump.target !== artifactTarget) setJump({ target: artifactTarget, version });
  return open && taskId ? (
    <ArtifactBrowser
      key={JSON.stringify([instanceId, taskId, version])}
      base={taskApi(instanceId, taskId)}
      revision={revision}
      target={artifactTarget}
    />
  ) : null;
}

const fileFilters: ReadonlyArray<{ value: FileFilter; label: string }> = [
  { value: "all", label: "全部" },
  { value: "spec", label: "规格" },
  { value: "run", label: "运行记录" },
];

function FilePreview({ base, file, revision }: { base: string; file: FileSelection; revision: number }) {
  const query = new URLSearchParams(file);
  const metadataPath = `${base}/artifact?${query}`;
  const preview = useResource<ArtifactPreview>(metadataPath, revision);
  const [mode, setMode] = useInteractionState<"rendered" | "source">(
    `artifact.preview.mode.${file.scope}.${file.path}`,
    "rendered",
  );
  const markdown = /\.m(?:d|arkdown)$/i.test(file.path);
  const image = /\.(?:avif|bmp|gif|ico|jpe?g|png|webp)$/i.test(file.path);
  let resource = preview.resource;
  if (image && resource.state === "failed") {
    resource = { ...resource, error: { ...resource.error, retryable: true } };
  } else if (image && resource.state === "ready" && resource.updateError) {
    resource = { ...resource, updateError: { ...resource.updateError, retryable: true } };
  }
  return (
    <ResourceView resource={resource} retry={preview.retry}>
      {(value) =>
        value.scope !== file.scope || value.path !== file.path ? (
          <Empty>返回的文件与所选路径不一致。请选择文件重新读取。</Empty>
        ) : "kind" in value ? (
          <ArtifactImagePreview
            mediaPath={`${base}/artifact-media?${query}`}
            metadataPath={metadataPath}
            metadata={value}
            metadataFailed={resource.state === "ready" && resource.updateError !== undefined}
            retry={preview.retry}
          />
        ) : (
          <>
            <div className="file-preview-header">
              <p className="file-path mono">{value.path}</p>
              {markdown && (
                <div className="drawer-toolbar" role="group" aria-label="Markdown 预览模式">
                  <button
                    className="control"
                    type="button"
                    aria-pressed={mode === "rendered"}
                    onClick={() => setMode("rendered")}
                  >
                    渲染视图
                  </button>
                  <button
                    className="control"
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
              <p className="warning-note" role="status">
                预览已截断，完整内容请查看本地源文件。
              </p>
            )}
            <MarkdownView
              evidenceKey={JSON.stringify(["artifact", file.scope, file.path])}
              text={value.text}
              markdown={value.markdown}
              mode={markdown ? mode : "source"}
            />
          </>
        )
      }
    </ResourceView>
  );
}

interface ChainCheck {
  revision: number;
  connectionRevision?: number;
  attempt: number;
  before?: Resource<ChainVerification>;
}

/** Keep focused event lookup separate from normal filters, paging, and explicit chain checks. */
export function LedgerEventsDrawer({
  instanceId,
  taskId,
  open,
  revision,
  connectionRevision,
  target,
}: ModuleProps) {
  const eventTarget = target?.kind === "event" ? target : undefined;
  const [selection, setSelection] = useInteractionState("events.selection", {
    target: eventTarget,
    seq: eventTarget?.seq,
  });
  const focused = selection.target === eventTarget ? selection.seq : eventTarget?.seq;
  if (selection.target !== eventTarget) setSelection({ target: eventTarget, seq: focused });
  const clearFocus = () => setSelection({ target: eventTarget, seq: undefined });
  const searchFocus = useInteractionPosition<HTMLInputElement>("events.search", "focus");
  const typeFocus = useInteractionPosition<HTMLInputElement>("events.type", "focus");
  const [terms, setTerms] = useInteractionState("events.terms", { q: "", type: "" });
  const [filters, setFilters] = useInteractionState("events.filters", terms);
  const [pages, setPages] = useInteractionState<Array<string | number>>("events.pages", []);
  const [check, setCheck] = useState<ChainCheck>();
  const client = useContext(SnapshotContext);

  const base = open && taskId ? taskApi(instanceId, taskId) : null;
  const parameters = new URLSearchParams({ limit: focused == null ? "50" : "1" });
  const cursor = focused == null ? pages.at(-1) : focused < Number.MAX_SAFE_INTEGER ? focused + 1 : null;
  if (cursor != null) parameters.set("cursor", String(cursor));
  if (focused == null && filters.q) parameters.set("q", filters.q);
  if (focused == null && filters.type) parameters.set("type", filters.type);
  const events = useResource<EventPage>(base ? `${base}/events?${parameters}` : null, revision);
  const chainPath = base ? `${base}/verify-chain` : null;
  const showChain = open && check?.revision === revision && check.connectionRevision === connectionRevision;
  const chain = useResource<ChainVerification>(showChain ? chainPath : null, check?.attempt);
  const checkChain = () =>
    setCheck((previous) => ({
      revision,
      connectionRevision,
      attempt: (previous?.attempt ?? 0) + 1,
      before: chainPath ? (client?.get<ChainVerification>(chainPath) ?? chain.resource) : undefined,
    }));
  const result =
    chain.resource === check?.before
      ? { state: "loading" as const }
      : chain.resource.state === "ready" && chain.resource.updateError
        ? { state: "failed" as const, error: chain.resource.updateError }
        : chain.resource;
  if (!open) return null;
  return (
    <div className="event-browser">
      <form
        className="drawer-toolbar event-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setFilters({ q: terms.q.trim(), type: terms.type.trim() });
          setPages([]);
          clearFocus();
        }}
      >
        <label className="control search">
          <Search size={16} />
          <input
            ref={searchFocus}
            type="search"
            data-main-search
            placeholder="全文搜索"
            aria-label="事件全文搜索"
            value={terms.q}
            onChange={(event) => setTerms({ ...terms, q: event.currentTarget.value })}
          />
        </label>
        <label className="control">
          <input
            ref={typeFocus}
            type="text"
            placeholder="精确事件类型"
            aria-label="事件类型"
            className="mono"
            value={terms.type}
            onChange={(event) => setTerms({ ...terms, type: event.currentTarget.value })}
          />
        </label>
        <button className="control" type="submit">
          筛选
        </button>
        <button className="control chain-trigger" type="button" onClick={checkChain}>
          <ShieldCheck size={16} />
          验证链完整性
        </button>
      </form>
      {showChain && (
        <ResourceView resource={result} retry={checkChain}>
          {(value) => (
            <div className="chain-result" role="status">
              <State state={value.ok ? "pass" : "fail"} /> 核验了 {value.checked_tasks} 个任务、
              {value.checked_events} 条事件
              {value.errors.length > 0 && <DataBlock value={value.errors} />}
            </div>
          )}
        </ResourceView>
      )}
      {focused != null && (
        <div className="drawer-toolbar">
          <strong className="mono">事件 #{focused}</strong>
          <button className="control" type="button" onClick={clearFocus}>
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
                <Empty>{focused == null ? "没有匹配的事件。" : `找不到事件 #${focused}。`}</Empty>
              ) : (
                <ol className="event-list">
                  {rows.map((event) => (
                    <li key={event.seq}>
                      <InteractionDetails
                        key={focused === event.seq ? "focused" : "normal"}
                        stateKey={`events.detail.${event.seq}.${focused === event.seq}`}
                        open={focused === event.seq}
                      >
                        <summary>
                          <ChevronRight size={16} />
                          <code>#{event.seq}</code>
                          <code>{event.event_type}</code>
                          {event.status && <State state={event.status} />}
                          <time>{timestamp(event.ts)}</time>
                        </summary>
                        <DataBlock value={event} />
                      </InteractionDetails>
                    </li>
                  ))}
                </ol>
              )}
              {focused == null && (next != null || pages.length > 0) && (
                <nav className="drawer-toolbar" aria-label="事件分页">
                  <button
                    className="control"
                    type="button"
                    disabled={pages.length === 0}
                    onClick={() => setPages(pages.slice(0, -1))}
                  >
                    上一页
                  </button>
                  <span className="mono">第 {pages.length + 1} 页</span>
                  <button
                    className="control"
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
