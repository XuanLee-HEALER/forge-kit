import { InteractionRegion, useInteractionState } from "../../interaction-state";
import { Fragment } from "react";
import { useResource } from "../../client";
import { Empty, ResourceView } from "../../components";
import type { ChangeList, DiffHunk, DiffLine, FileDiff } from "../../contracts";
import { ObservationWarnings } from "../observation-warnings";
import { changeParameters } from "./state";
import { ChangeCounts } from "./tree";

type DiffView = "unified" | "split";
type SplitSide = { line: DiffLine; marker?: string };
type SplitRow = { old?: SplitSide; new?: SplitSide };

const linePrefix = { add: "+", delete: "−", context: " ", "no-newline": "" };

/** Pair adjacent change lines in order, keeping context and end-of-file markers attached. */
function splitLines(lines: DiffLine[]) {
  const rows: SplitRow[] = [];
  let deleted: SplitSide[] = [];
  let added: SplitSide[] = [];
  let previous: SplitSide[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(deleted.length, added.length); i++) {
      rows.push({ old: deleted[i], new: added[i] });
    }
    deleted = [];
    added = [];
  };
  for (const line of lines) {
    const side = { line };
    if (line.type === "no-newline") {
      for (const half of previous) half.marker = line.text;
      continue;
    }
    if (line.type === "delete") deleted.push(side);
    else if (line.type === "add") added.push(side);
    else {
      flush();
      rows.push({ old: side, new: side });
    }
    previous = [side];
  }
  flush();
  return rows;
}

function SplitCell({ side, name }: { side?: SplitSide; name: "old" | "new" }) {
  const number = name === "old" ? side?.line.old_line : side?.line.new_line;
  return (
    <Fragment>
      <td className="diff-number" data-line={side?.line.type}>
        {number}
      </td>
      <td className="diff-code" data-line={side?.line.type}>
        {side && (
          <>
            <span className="diff-sign" aria-hidden="true">
              {linePrefix[side.line.type]}
            </span>
            {side.line.text}
            {side.marker && <span className="diff-marker">{side.marker}</span>}
          </>
        )}
      </td>
    </Fragment>
  );
}

function DiffHunkRows({ hunk, view }: { hunk: DiffHunk; view: DiffView }) {
  return (
    <tbody>
      <tr className="diff-hunk">
        <td colSpan={view === "split" ? 4 : 3}>
          @@ -{hunk.old_start},{hunk.old_count} +{hunk.new_start},{hunk.new_count} @@
        </td>
      </tr>
      {view === "split"
        ? splitLines(hunk.lines).map((row, index) => (
            <tr key={index}>
              <SplitCell side={row.old} name="old" />
              <SplitCell side={row.new} name="new" />
            </tr>
          ))
        : hunk.lines.map((line, index) => (
            <tr key={index} data-line={line.type}>
              <td className="diff-number">{line.old_line}</td>
              <td className="diff-number">{line.new_line}</td>
              <td className="diff-code">
                <span className="diff-sign" aria-hidden="true">
                  {linePrefix[line.type]}
                </span>
                {line.text}
              </td>
            </tr>
          ))}
    </tbody>
  );
}

function DiffBody({ value, view }: { value: FileDiff; view: DiffView }) {
  const positionKey = JSON.stringify([
    "changes.patch",
    value.repo,
    value.mode,
    value.commit,
    value.base_sha,
    value.head_sha,
    value.path,
    view,
  ]);
  if (!value.available) return <Empty>该文件差异当前不可用。</Empty>;
  if (value.binary) return <Empty>二进制文件，没有文本差异。</Empty>;
  if (value.truncated) return <Empty>补丁超过显示上限，正文已省略。</Empty>;
  if (!value.hunks.length) return <Empty>该文件没有可显示的文本行差异。</Empty>;
  return (
    <InteractionRegion
      stateKey={positionKey}
      className="diff-scroll"
      tabIndex={0}
      role="region"
      aria-label="文件补丁"
    >
      <table className="diff-lines mono" data-view={view}>
        <thead>
          {view === "split" ? (
            <tr>
              <th colSpan={2} scope="colgroup">
                旧版本
              </th>
              <th colSpan={2} scope="colgroup">
                新版本
              </th>
            </tr>
          ) : (
            <tr>
              <th scope="col">旧</th>
              <th scope="col">新</th>
              <th scope="col">代码</th>
            </tr>
          )}
        </thead>
        {value.hunks.map((hunk, index) => (
          <DiffHunkRows key={index} hunk={hunk} view={view} />
        ))}
      </table>
    </InteractionRegion>
  );
}

/** An unavailable diff may omit file and SHA data, but must answer the requested scope. */
function matchesDiff(value: FileDiff, path: string, selection: NonNullable<ChangeList["selected"]>) {
  return (
    value.repo === selection.repo &&
    value.mode === selection.mode &&
    value.commit === selection.commit &&
    (!value.available ||
      (value.path === path && value.base_sha === selection.base_sha && value.head_sha === selection.head_sha))
  );
}

/** Read a single clicked file and switch its presentation without another request. */
export function DiffPreview({
  base,
  path,
  selection,
  revision,
}: {
  base: string;
  path: string;
  selection: NonNullable<ChangeList["selected"]>;
  revision: number;
}) {
  const [view, setView] = useInteractionState<DiffView>("changes.view", "unified");
  const params = changeParameters({ ...selection, commit: selection.commit ?? undefined });
  params.set("path", path);
  const request = useResource<FileDiff>(`${base}/diff?${params}`, revision);
  return (
    <section className="diff-preview" aria-label="代码差异内容">
      <div className="diff-preview-toolbar">
        <code className="file-path">{path}</code>
        <div className="diff-view-toggle" role="group" aria-label="差异显示方式">
          {(["unified", "split"] as const).map((value) => (
            <button
              className="control"
              type="button"
              key={value}
              aria-pressed={view === value}
              onClick={() => setView(value)}
            >
              {value === "unified" ? "Unified" : "Split"}
            </button>
          ))}
        </div>
      </div>
      <ResourceView {...request}>
        {(value) =>
          matchesDiff(value, path, selection) ? (
            <>
              {value.old_path && value.old_path !== value.path && (
                <p className="diff-previous-path muted">
                  原路径 <code>{value.old_path}</code>
                </p>
              )}
              {value.available && <ChangeCounts added={value.added} deleted={value.deleted} />}
              <ObservationWarnings warnings={value.warnings} />
              <DiffBody
                key={JSON.stringify([
                  value.repo,
                  value.mode,
                  value.commit,
                  value.base_sha,
                  value.head_sha,
                  value.path,
                  value.available,
                  value.binary,
                  value.truncated,
                  Boolean(value.hunks.length),
                ])}
                value={value}
                view={view}
              />
            </>
          ) : (
            <Empty>文件差异与当前比较范围不一致，请刷新变更。</Empty>
          )
        }
      </ResourceView>
    </section>
  );
}
