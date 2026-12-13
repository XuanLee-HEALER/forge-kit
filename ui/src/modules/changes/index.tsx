import { GitBranch, RotateCw, Search } from "lucide-preact";
import { useState } from "preact/hooks";
import { Empty, ResourceView, Section } from "../../components";
import type { ChangeList } from "../../contracts";
import type { ModuleProps } from "../../registry/types";
import { ObservationWarnings } from "../observation-warnings";
import { DiffPreview } from "./preview";
import { useChanges } from "./state";
import { ChangeCounts, ChangedFileTree } from "./tree";

const filters = [
  ["all", "全部"],
  ["locked_test", "锁定测试"],
  ["restricted_path", "快轨禁区"],
  ["binary", "二进制"],
] as const;

type Filter = (typeof filters)[number][0];

function ChangeRefresh({ stale, refresh }: { stale: boolean; refresh: () => void }) {
  return (
    <div class="change-refresh">
      {stale && (
        <span class="warning-note" role="status">
          变更数据待刷新
        </span>
      )}
      <button class="control" type="button" onClick={refresh}>
        <RotateCw size={15} aria-hidden="true" />
        刷新变更
      </button>
    </div>
  );
}

function RepoPicker({ list, select }: { list: ChangeList; select: (repo: string) => void }) {
  if (!list.selected) return null;
  return (
    <label class="change-repo">
      <GitBranch size={15} aria-hidden="true" />
      {list.repos.length === 1 ? (
        <span class="mono">{list.selected.repo}</span>
      ) : (
        <select
          class="control mono"
          aria-label="仓库"
          value={list.selected.repo}
          onChange={(event) => select(event.currentTarget.value)}
        >
          {list.repos.map(({ repo }) => (
            <option value={repo} key={repo}>
              {repo}
            </option>
          ))}
        </select>
      )}
      {list.selected.branch && (
        <span class="change-branch mono" title={list.selected.branch}>
          {list.selected.branch}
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

/** Show the default directory snapshot and open the drawer only after explicit action. */
export function ChangedFiles({ openDig }: ModuleProps) {
  const state = useChanges();
  if (!state) return null;
  return (
    <Section title="变更文件" label={<ChangeRefresh {...state} />}>
      <ResourceView {...state.list}>
        {(list) => {
          const { selected, totals } = list;
          return (
            <div class="change-summary">
              <ObservationWarnings warnings={list.warnings} />
              <div class="change-summary-top">
                <RepoPicker list={list} select={(repo) => state.selectScope({ repo, mode: "range" })} />
                {selected && list.available && (
                  <p class="change-totals">
                    <strong>{totals.files}</strong> 个文件
                    <ChangeCounts added={totals.added} deleted={totals.deleted} />
                  </p>
                )}
              </div>
              {selected && list.available && list.files.length ? (
                <ChangedFileTree
                  key={state.version}
                  files={list.files}
                  repo={selected.repo}
                  select={(path) => openDig({ kind: "diff", repo: selected.repo, path, mode: selected.mode })}
                />
              ) : (
                <ChangeEmpty list={list} />
              )}
            </div>
          );
        }}
      </ResourceView>
    </Section>
  );
}

function ScopeControls({
  list,
  selectScope,
}: {
  list: ChangeList;
  selectScope: NonNullable<ReturnType<typeof useChanges>>["selectScope"];
}) {
  const { selected, commits } = list;
  if (!selected) return null;
  const { repo, mode, working_available, working_unavailable_reason } = selected;
  return (
    <div class="change-scope">
      <RepoPicker list={list} select={(repo) => selectScope({ repo, mode: "range" })} />
      <div class="change-scope-buttons" role="group" aria-label="比较范围">
        <button
          class="control"
          type="button"
          aria-pressed={mode === "range"}
          onClick={() => selectScope({ repo, mode: "range" })}
        >
          完整变更
        </button>
        <select
          class="control"
          aria-label="单提交"
          value={mode === "commit" ? (selected.commit ?? "") : ""}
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
          class="control"
          type="button"
          aria-pressed={mode === "working"}
          title={working_unavailable_reason ?? undefined}
          disabled={!working_available}
          onClick={() => selectScope({ repo, mode: "working" })}
        >
          工作区
        </button>
      </div>
      {!working_available && (
        <p class="warning-note">{working_unavailable_reason ?? "当前挂载没有可比较的工作区。"}</p>
      )}
    </div>
  );
}

function ChangeBrowser({
  base,
  list,
  initialPath,
}: {
  base: string;
  list: ChangeList;
  initialPath?: string;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [selectedPath, setPath] = useState(initialPath);
  const { selected, files } = list;
  if (!selected || !list.available || !files.length) return <ChangeEmpty list={list} />;
  const term = search.trim().toLowerCase();
  const visible = files.filter(
    (file) =>
      (filter === "all" || file[filter]) &&
      (!term || file.path.toLowerCase().includes(term) || file.old_path?.toLowerCase().includes(term)),
  );
  const path = files.some((file) => file.path === selectedPath) ? selectedPath : undefined;
  return (
    <div class="change-browser">
      <aside class="change-sidebar">
        <label class="control search">
          <Search size={16} aria-hidden="true" />
          <input
            type="search"
            aria-label="搜索文件"
            placeholder="搜索文件"
            value={search}
            onInput={(event) => setSearch(event.currentTarget.value)}
          />
        </label>
        <div class="change-filters" role="group" aria-label="变更文件筛选">
          {filters.map(([value, label]) => (
            <button
              class="control"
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
      <div class="change-detail">
        {path ? (
          <DiffPreview base={base} path={path} selection={selected} />
        ) : (
          <Empty>选择一个文件查看代码差异。</Empty>
        )}
      </div>
    </div>
  );
}

/** Reuse the summary snapshot; discard the current file when a new comparison starts. */
export function GitDiffViewer({ target }: ModuleProps) {
  const state = useChanges();
  const [openedAt] = useState(state?.version);
  if (!state?.base) return null;
  const base = state.base;
  return (
    <div class="git-viewer">
      <div class="change-view-header">
        <ChangeRefresh {...state} />
      </div>
      <ResourceView {...state.list}>
        {(list) => {
          const initialPath =
            target?.kind === "diff" &&
            openedAt === state.version &&
            target.repo === list.selected?.repo &&
            target.mode === list.selected.mode
              ? target.path
              : undefined;
          return (
            <>
              <ScopeControls list={list} selectScope={state.selectScope} />
              <ObservationWarnings warnings={list.warnings} />
              <ChangeBrowser key={state.version} base={base} list={list} initialPath={initialPath} />
            </>
          );
        }}
      </ResourceView>
    </div>
  );
}
