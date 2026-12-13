import { ChevronDown, ChevronRight, File, Folder, FolderOpen } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { Empty } from "../components";
import type { ArtifactNode, ArtifactScope, ArtifactTree } from "../contracts";

export type FileSelection<Scope extends string = ArtifactScope> = { scope: Scope; path: string };
export type FileFilter = "all" | ArtifactScope;

const artifactRoots = [
  { scope: "spec", name: "specs/" },
  { scope: "run", name: "runs/" },
] as const;
const alphabet = new Intl.Collator("en", { sensitivity: "base" });

function directoryKey(scope: string, path: string) {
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
export function fileAncestors(target: FileSelection<string>): string[] {
  const parts = target.path.split("/");
  const keys = [directoryKey(target.scope, "")];
  let path = "";
  for (const part of parts.slice(0, -1)) {
    path = path ? `${path}/${part}` : part;
    keys.push(directoryKey(target.scope, path));
  }
  return keys;
}

interface BranchProps<Scope extends string> {
  expanded: ReadonlySet<string>;
  toggle: (key: string) => void;
  selected?: FileSelection<Scope>;
  select: (file: FileSelection<Scope>) => void;
  renderFile?: (node: ArtifactNode) => ComponentChildren;
}

function FolderBranch<Scope extends string>({
  branch,
  scope,
  path,
  name,
  nodes,
}: {
  branch: BranchProps<Scope>;
  scope: Scope;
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
              <li key={`${node.kind}:${node.path}`}>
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
                    {branch.renderFile ? branch.renderFile(node) : node.name}
                  </button>
                )}
              </li>
            ))}
          </ul>
        ))}
    </>
  );
}

type TreeSelection<Scope extends string> = Pick<BranchProps<Scope>, "selected" | "select"> & {
  target?: FileSelection<Scope>;
};

type ArtifactTreeProps = TreeSelection<ArtifactScope> & {
  groups: ArtifactTree;
  filter: FileFilter;
};

type SingleRootTreeProps = TreeSelection<"changes"> & {
  root: { name: string; nodes: ArtifactNode[] };
  label: string;
  renderFile: NonNullable<BranchProps<"changes">["renderFile"]>;
};

/** Browse artifact roots or one changes root with the same ordering and target expansion. */
export function FileTree(props: ArtifactTreeProps): ReturnType<typeof FileTreeRoots>;
export function FileTree(props: SingleRootTreeProps): ReturnType<typeof FileTreeRoots>;
export function FileTree(props: ArtifactTreeProps | SingleRootTreeProps) {
  if ("root" in props) {
    const { root, label, ...selection } = props;
    return <FileTreeRoots roots={[{ scope: "changes", ...root }]} label={label} {...selection} />;
  }
  const { groups, filter, ...selection } = props;
  const roots = artifactRoots.map((root) => ({ ...root, nodes: groups[root.scope] }));
  return <FileTreeRoots roots={roots} filter={filter} label="任务文件" {...selection} />;
}

function FileTreeRoots<Scope extends string>({
  roots,
  filter = "all",
  label,
  selected,
  target,
  select,
  renderFile,
}: TreeSelection<Scope> & {
  roots: readonly { scope: Scope; name: string; nodes: ArtifactNode[] }[];
  filter?: "all" | Scope;
  label: string;
  renderFile?: BranchProps<Scope>["renderFile"];
}) {
  const [state, setState] = useState(() => ({
    target,
    expanded: new Set([
      ...roots.map(({ scope }) => directoryKey(scope, "")),
      ...(target ? fileAncestors(target) : []),
    ]),
  }));
  if (state.target !== target) {
    const expanded = new Set([...state.expanded, ...(target ? fileAncestors(target) : [])]);
    setState({ target, expanded });
  }
  const nav = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!nav.current || !target || selected?.scope !== target.scope || selected.path !== target.path) return;
    const button = nav.current.querySelector<HTMLButtonElement>('.file-node[aria-pressed="true"]');
    if (!button) return;
    const bounds = nav.current.getBoundingClientRect();
    const file = button.getBoundingClientRect();
    if (file.top < bounds.top) nav.current.scrollTop += file.top - bounds.top;
    else if (file.bottom > bounds.bottom) nav.current.scrollTop += file.bottom - bounds.bottom;
  }, [target, selected]);
  const branch: BranchProps<Scope> = {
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
    renderFile,
  };

  return (
    <nav ref={nav} aria-label={label} tabIndex={0}>
      <ul class="file-tree">
        {roots
          .filter(({ scope }) => filter === "all" || filter === scope)
          .map(({ scope, name, nodes }) => (
            <li key={scope}>
              <FolderBranch branch={branch} scope={scope} path="" name={name} nodes={nodes} />
            </li>
          ))}
      </ul>
    </nav>
  );
}
