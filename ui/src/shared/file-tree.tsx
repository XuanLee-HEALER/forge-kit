import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from "lucide-preact";
import { useState } from "preact/hooks";
import { Empty } from "../components";
import type { ArtifactNode, ArtifactScope, ArtifactTree } from "../contracts";

export type FileSelection = { scope: ArtifactScope; path: string };
export type FileFilter = "all" | ArtifactScope;

const names: Record<ArtifactScope, string> = { spec: "specs/", run: "runs/" };
const alphabet = new Intl.Collator("en", { sensitivity: "base" });

function directoryKey(scope: ArtifactScope, path: string) {
  return `${scope}:${path}`;
}

/** Use stable name ordering within the directory and file groups at every level. */
export function sortFileNodes(nodes: readonly ArtifactNode[]): ArtifactNode[] {
  return nodes.toSorted((a, b) => {
    if (a.kind !== b.kind) return a.kind === "directory" ? -1 : 1;
    return alphabet.compare(a.name, b.name) || (a.name < b.name ? -1 : Number(a.name > b.name));
  });
}

/** Return the scoped paths for the root and each lexical ancestor of a file target. */
export function fileAncestors(target: FileSelection): string[] {
  const parts = target.path.split("/");
  const keys = [directoryKey(target.scope, "")];
  let path = "";
  for (const part of parts.slice(0, -1)) {
    path = path ? `${path}/${part}` : part;
    keys.push(directoryKey(target.scope, path));
  }
  return keys;
}

interface BranchProps {
  expanded: ReadonlySet<string>;
  toggle: (key: string) => void;
  selected?: FileSelection;
  select: (file: FileSelection) => void;
}

function FolderBranch({
  branch,
  scope,
  path,
  name,
  nodes,
}: {
  branch: BranchProps;
  scope: ArtifactScope;
  path: string;
  name: string;
  nodes: ArtifactNode[];
}) {
  const key = directoryKey(scope, path);
  const open = branch.expanded.has(key);
  const Chevron = open ? ChevronDown : ChevronRight;
  const Icon = open ? FolderOpen : Folder;
  return (
    <>
      <button type="button" class="file-folder" aria-expanded={open} onClick={() => branch.toggle(key)}>
        <Chevron size={13} aria-hidden="true" />
        <Icon size={16} aria-hidden="true" />
        {name}
      </button>
      {open &&
        (nodes.length === 0 ? (
          <Empty>这一组没有可浏览的文件。</Empty>
        ) : (
          <ul class="file-tree">
            {sortFileNodes(nodes).map((node) => (
              <li key={node.path}>
                {node.kind === "directory" ? (
                  <FolderBranch
                    branch={branch}
                    scope={scope}
                    path={node.path}
                    name={node.name}
                    nodes={node.children ?? []}
                  />
                ) : (
                  <button
                    class="file-node"
                    type="button"
                    title={node.path}
                    aria-pressed={branch.selected?.scope === scope && branch.selected.path === node.path}
                    onClick={() => branch.select({ scope, path: node.path })}
                  >
                    <File size={16} aria-hidden="true" />
                    {node.name}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ))}
    </>
  );
}

/** Browse the supplied roots and reveal the ancestors whenever a new external target arrives. */
export function FileTree({
  groups,
  filter,
  selected,
  target,
  select,
}: {
  groups: ArtifactTree;
  filter: FileFilter;
  selected?: FileSelection;
  target?: FileSelection;
  select: (file: FileSelection) => void;
}) {
  const [state, setState] = useState(() => ({
    target,
    expanded: new Set([
      ...Object.keys(names).map((scope) => directoryKey(scope as ArtifactScope, "")),
      ...(target ? fileAncestors(target) : []),
    ]),
  }));
  if (state.target !== target) {
    const expanded = new Set([...state.expanded, ...(target ? fileAncestors(target) : [])]);
    setState({ target, expanded });
  }
  const branch: BranchProps = {
    expanded: state.expanded,
    toggle: (key) => {
      setState((previous) => {
        const expanded = new Set(previous.expanded);
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        return { ...previous, expanded };
      });
    },
    selected,
    select,
  };

  return (
    <nav aria-label="任务文件">
      <ul class="file-tree">
        {(["spec", "run"] as const)
          .filter((scope) => filter === "all" || filter === scope)
          .map((scope) => (
            <li key={scope}>
              <FolderBranch branch={branch} scope={scope} path="" name={names[scope]} nodes={groups[scope]} />
            </li>
          ))}
      </ul>
    </nav>
  );
}
