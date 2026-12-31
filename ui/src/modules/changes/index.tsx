import { useInteractionPosition, useInteractionState } from "../../interaction-state";
import { GitBranch, RotateCw, Search } from "../../icons";
import { useLayoutEffect } from "react";
import { taskApi } from "../../client";
import { Empty, ResourceView } from "../../components";
import type { ChangeList } from "../../contracts";
import type { DigTarget, ModuleProps } from "../../registry/types";
import { ObservationWarnings } from "../observation-warnings";
import { DiffPreview } from "./preview";
import { type ChangeScope, matchesScope, useChangeRequest } from "./state";
import { ChangeCounts, ChangedFileTree } from "./tree";

export { changeTopics } from "./state";

const filters = [
  ["all", "全部"],
  ["locked_test", "锁定测试"],
  ["restricted_path", "快轨禁区"],
  ["binary", "二进制"],
] as const;

type Filter = (typeof filters)[number][0];

function ChangeRefresh({ stale, refresh }: { stale: boolean; refresh: () => void }) {
  return (
    <div className="change-refresh">
      {stale && (
        <span className="warning-note" role="status">
          变更数据待刷新
        </span>
      )}
      <button className="control" type="button" onClick={refresh}>
        <RotateCw size={15} aria-hidden="true" />
        刷新变更
      </button>
    </div>
  );
}

function RepoPicker({
  list,
  repo,
  select,
}: {
  list: ChangeList;
  repo?: string;
  select: (repo: string) => void;
}) {
  if (!repo) return null;
  const branch = list.repos.find((row) => row.repo === repo)?.branch;
  return (
    <label className="change-repo">
      <GitBranch size={15} aria-hidden="true" />
      {list.repos.length === 1 ? (
        <span className="mono">{repo}</span>
      ) : (
        <select
          className="control mono"
          aria-label="仓库"
          value={repo}
          onChange={(event) => select(event.currentTarget.value)}
        >
          {list.repos.map(({ repo }) => (
            <option value={repo} key={repo}>
              {repo}
            </option>
          ))}
        </select>
      )}
      {branch && (
        <span className="change-branch mono" title={branch}>
          {branch}
        </span>
      )}
    </label>
  );
}

function ChangeEmpty({ list }: { list: ChangeList }) {
  return (
    <Empty>
      {!list.selected
        ? "此任务没有仓库挂载。"
        : list.available
          ? "此范围内没有文件变更。"
          : "当前范围的变更不可用。"}
    </Empty>
  );
}

function ScopeControls({
  list,
  scope,
  selectScope,
}: {
  list: ChangeList;
  scope: ChangeScope;
  selectScope: ReturnType<typeof useChangeRequest>["selectScope"];
}) {
  const repo = scope.repo ?? list.selected?.repo;
  if (!repo) return null;
  const comparison = list.selected?.repo === repo ? list.selected : undefined;
  const { mode, commit } = scope;
  const { working_available, working_unavailable_reason } = comparison ?? {};
  const commits = comparison ? list.commits : [];
  return (
    <>
      <RepoPicker list={list} repo={repo} select={(repo) => selectScope({ repo, mode: "range" })} />
      <div className="change-scope-buttons" role="group" aria-label="比较范围">
        <button
          className="control"
          type="button"
          aria-pressed={mode === "range"}
          onClick={() => selectScope({ repo, mode: "range" })}
        >
          完整变更
        </button>
        <select
          className="control"
          aria-label="单提交"
          value={mode === "commit" ? (commit ?? "") : ""}
          disabled={!commits.length}
          onChange={(event) => {
            const commit = event.currentTarget.value;
            if (commit) selectScope({ repo, mode: "commit", commit });
          }}
        >
          <option value="" disabled>
            单提交
          </option>
          {commits.map(({ sha, title }) => (
            <option key={sha} value={sha} title={sha}>
              {sha.slice(0, 10)} · {title}
            </option>
          ))}
        </select>
        <button
          className="control"
          type="button"
          aria-pressed={mode === "working"}
          title={working_unavailable_reason ?? undefined}
          disabled={!working_available}
          onClick={() => selectScope({ repo, mode: "working" })}
        >
          工作区
        </button>
      </div>
      {comparison && !working_available && (
        <p className="warning-note">{working_unavailable_reason ?? "当前挂载没有可比较的工作区。"}</p>
      )}
    </>
  );
}

function ChangeBrowser({
  base,
  list,
  initialPath,
  patchVersion,
}: {
  base: string;
  list: ChangeList;
  initialPath?: string;
  patchVersion: number;
}) {
  const searchFocus = useInteractionPosition<HTMLInputElement>("changes.search", "focus");
  const [filter, setFilter] = useInteractionState<Filter>("changes.filter", "all");
  const [search, setSearch] = useInteractionState("changes.search", "");
  const [selectedPath, setPath] = useInteractionState("changes.path", initialPath);
  const { selected, files } = list;
  const path = list.available && files.some((file) => file.path === selectedPath) ? selectedPath : undefined;
  useLayoutEffect(() => {
    if (!path && selectedPath) setPath(undefined);
  }, [path, selectedPath]);
  const missingTarget =
    list.available && !path && initialPath && !files.some((file) => file.path === initialPath);
  const missingNote = missingTarget && (
    <p className="warning-note" role="status">
      当前变更范围内没有目标文件 <code>{initialPath}</code>。
    </p>
  );
  if (!selected || !list.available || !files.length) {
    return (
      <>
        {missingNote}
        <ChangeEmpty list={list} />
      </>
    );
  }
  const term = search.trim().toLowerCase();
  const visible = files.filter(
    (file) =>
      (filter === "all" || file[filter]) &&
      (!term || file.path.toLowerCase().includes(term) || file.old_path?.toLowerCase().includes(term)),
  );
  return (
    <div className="change-browser">
      <aside className="change-sidebar">
        <label className="control search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            data-main-search
            ref={searchFocus}
            aria-label="搜索文件"
            placeholder="搜索文件"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />
        </label>
        <div className="change-filters" role="group" aria-label="变更文件筛选">
          {filters.map(([value, label]) => (
            <button
              className="control"
              type="button"
              aria-pressed={filter === value}
              key={value}
              onClick={() => setFilter(value)}
            >
              {label}
            </button>
          ))}
        </div>
        {visible.length ? (
          <ChangedFileTree files={visible} repo={selected.repo} selected={path} select={setPath} />
        ) : (
          <Empty>没有符合筛选条件的文件。</Empty>
        )}
      </aside>
      <div className="change-detail">
        {missingNote}
        {path ? (
          <DiffPreview base={base} path={path} selection={selected} revision={patchVersion} />
        ) : (
          <Empty>选择一个文件查看代码差异。</Empty>
        )}
      </div>
    </div>
  );
}

type DiffTarget = Extract<DigTarget, { kind: "diff" }>;

function ChangeComparison({
  instanceId,
  taskId,
  revision,
  connectionRevision,
  target,
}: Pick<ModuleProps, "instanceId" | "revision" | "connectionRevision"> & {
  taskId: string;
  target?: DiffTarget;
}) {
  const base = taskApi(instanceId, taskId);
  const needsCommit = target?.mode === "commit" && !target.commit;
  const state = useChangeRequest(
    base,
    taskId,
    { repo: target?.repo, mode: needsCommit ? "range" : (target?.mode ?? "range"), commit: target?.commit },
    revision,
    connectionRevision,
  );
  return (
    <div className="git-viewer">
      <div className="change-scope">
        {state.controls && (
          <ScopeControls list={state.controls} scope={state.scope} selectScope={state.selectScope} />
        )}
        <ChangeRefresh {...state} />
      </div>
      <ResourceView {...state.list}>
        {(list) => {
          if (!matchesScope(list, taskId, state.scope)) return <Empty>当前范围的变更不可用。</Empty>;
          const { selected, totals } = list;
          const initialPath =
            !needsCommit &&
            state.scopeVersion === 0 &&
            selected?.repo === target?.repo &&
            selected?.mode === target?.mode
              ? target?.path
              : undefined;
          return (
            <>
              <ObservationWarnings warnings={list.warnings} />
              {needsCommit && state.scopeVersion === 0 && (
                <p className="warning-note">选择单提交后可查看文件差异。</p>
              )}
              {selected && list.available && (
                <p className="change-totals">
                  <strong>{totals.files}</strong> 个文件
                  <ChangeCounts added={totals.added} deleted={totals.deleted} />
                </p>
              )}
              <ChangeBrowser
                key={JSON.stringify([state.scopeVersion, selected?.repo, selected?.mode, selected?.commit])}
                base={base}
                list={list}
                initialPath={initialPath}
                patchVersion={state.patchVersion}
              />
            </>
          );
        }}
      </ResourceView>
    </div>
  );
}

/** Keep the comparison selectors, directory, and selected patch in the active workspace. */
export function ChangesWorkspace({ target, open, taskId, ...props }: ModuleProps) {
  const diffTarget = target?.kind === "diff" ? target : undefined;
  const [jump, setJump] = useInteractionState("changes.jump", { target: diffTarget, version: 0 });
  const version = jump.target === diffTarget ? jump.version : jump.version + 1;
  if (jump.target !== diffTarget) setJump({ target: diffTarget, version });
  return open && taskId ? (
    <ChangeComparison key={version} {...props} taskId={taskId} target={diffTarget} />
  ) : null;
}
