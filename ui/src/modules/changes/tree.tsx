import { useMemo } from "react";
import type { ArtifactNode, ChangedFile } from "../../contracts";
import { type FileSelection, FileTree } from "../../shared/file-tree";

type ChangeSelection = FileSelection<"changes">;

/** Retain one tree leaf per selectable display path and order folders through FileTree. */
function buildTree(files: readonly ChangedFile[]): ArtifactNode[] {
  const root: ArtifactNode[] = [];
  const directories = new Map<string, ArtifactNode[]>();
  for (const file of files) {
    const parts = file.path.split("/");
    const name = parts.pop() ?? file.path;
    let parent = root;
    let path = "";
    for (const part of parts) {
      path = path ? `${path}/${part}` : part;
      let children = directories.get(path);
      if (!children) {
        children = [];
        directories.set(path, children);
        parent.push({ kind: "directory", path, name: part, children });
      }
      parent = children;
    }
    parent.push({ kind: "file", path: file.path, name });
  }
  return root;
}

const statusNames: Record<ChangedFile["status"], string> = {
  A: "新增",
  M: "修改",
  D: "删除",
  R: "重命名",
  C: "复制",
  T: "类型变更",
  U: "未合并",
};

/** Render recorded counts verbatim, including a dash for unknown values. */
export function ChangeCounts({ added, deleted }: Pick<ChangedFile, "added" | "deleted">) {
  return (
    <span className="change-counts mono">
      <span className="change-added" aria-label={added == null ? "新增行数未知" : `新增 ${added} 行`}>
        {added == null ? "—" : `+${added}`}
      </span>
      <span className="change-deleted" aria-label={deleted == null ? "删除行数未知" : `删除 ${deleted} 行`}>
        {deleted == null ? "—" : `−${deleted}`}
      </span>
    </span>
  );
}

function FileMarks({ file }: { file: ChangedFile }) {
  return (
    <>
      <span className="change-status mono" data-status={file.status} title={statusNames[file.status]}>
        {file.status}
      </span>
      {file.locked_test && (
        <span className="change-mark" title="锁定测试">
          锁测
        </span>
      )}
      {file.restricted_path && (
        <span className="change-mark" title="快轨禁区">
          禁区
        </span>
      )}
      {file.binary && <span className="change-binary">二进制</span>}
    </>
  );
}

/** Share rendering between the summary and viewer, including selection and deep expansion. */
export function ChangedFileTree({
  files,
  repo,
  selected,
  select,
}: {
  files: ChangedFile[];
  repo: string;
  selected?: string;
  select: (path: string) => void;
}) {
  const { nodes, byPath } = useMemo(() => {
    const byPath = new Map(files.map((file) => [file.path, file]));
    return { nodes: buildTree([...byPath.values()]), byPath };
  }, [files]);
  const target = useMemo<ChangeSelection | undefined>(
    () => (selected ? { scope: "changes", path: selected } : undefined),
    [selected],
  );
  return (
    <FileTree
      root={{ name: `${repo === "." ? "." : repo}/`, nodes }}
      label="变更文件目录"
      target={target}
      selected={target}
      select={({ path }) => select(path)}
      renderFile={(node) => {
        const file = byPath.get(node.path);
        return file ? (
          <span className="change-file-entry">
            <span className="change-file-name mono">{node.name}</span>
            <span className="change-file-meta">
              <FileMarks file={file} />
              <ChangeCounts added={file.added} deleted={file.deleted} />
            </span>
          </span>
        ) : (
          node.name
        );
      }}
    />
  );
}
