import type { Note, SessionFile } from "./rollout-files";

/** Resolve aliases and select anchor ancestors and descendants, reporting inconsistent parent graphs. */
export function sessionTree(groups: Map<string, SessionFile[]>, anchors: string[], note: Note) {
  const aliases = new Map<string, Set<string>>();
  const children = new Map<string, Set<string>>();
  const parents = new Map<string, Set<string>>();
  /** Collect distinct relationships while retaining every candidate for ambiguous aliases and parents. */
  function add(map: Map<string, Set<string>>, key: string, value: string) {
    const values = map.get(key) ?? new Set<string>();
    values.add(value);
    map.set(key, values);
  }
  for (const [id, files] of groups) for (const file of files) if (file.alias) add(aliases, file.alias, id);
  /** Resolve an alias only when it identifies one captured session. */
  function canonical(ref: string) {
    if (groups.has(ref)) return ref;
    const matches = aliases.get(ref);
    return matches?.size === 1 ? matches.values().next().value! : ref;
  }
  for (const [id, files] of groups) {
    for (const file of files)
      if (file.parent) {
        const parent = canonical(file.parent);
        add(children, parent, id);
        add(parents, id, parent);
      }
  }

  const selected = new Set<string>();
  const roots = new Set<string>();
  const pending = [...new Set(anchors)];
  while (pending.length) {
    const ref = pending.pop()!;
    const id = canonical(ref);
    if (selected.has(id)) continue;
    if (!groups.has(id)) {
      note(aliases.has(ref) ? "Session anchor is ambiguous" : "Session anchor has no matching rollout");
      continue;
    }
    selected.add(id);
    const ancestors = parents.get(id);
    if ((ancestors?.size ?? 0) > 1) note("Conflicting rollout parent threads");
    if (!ancestors?.size) roots.add(id);
    for (const parent of ancestors ?? []) {
      if (groups.has(parent)) pending.push(parent);
      else {
        roots.add(id);
        note("Missing parent thread");
      }
    }
  }
  if (roots.size > 1) note("Multiple rollout roots");
  for (const id of selected) for (const child of children.get(id) ?? []) selected.add(child);
  const parentCounts = new Map<string, number>();
  const independent: string[] = [];
  for (const id of selected) {
    const ancestors = parents.get(id);
    let linked = 0;
    if (ancestors) {
      for (const parent of ancestors) if (selected.has(parent)) linked++;
      if (linked < ancestors.size) note("Missing parent thread");
      if (ancestors.size > 1) note("Conflicting rollout parent threads");
    }
    parentCounts.set(id, linked);
    if (!linked) independent.push(id);
  }
  for (const id of independent)
    for (const child of children.get(id) ?? []) {
      const remaining = parentCounts.get(child)! - 1;
      parentCounts.set(child, remaining);
      if (!remaining) independent.push(child);
    }
  if (independent.length < selected.size) note("Cycle in rollout parent threads");
  return {
    sessions: [...selected].sort().map((id) => ({ id, files: groups.get(id)! })),
    roots,
    parents,
    canonical,
  };
}
