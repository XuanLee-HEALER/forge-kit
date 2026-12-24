import { isSessionUuid, type Note, type SessionFile } from "../../rollout/rollout-files";

/** Resolve aliases and select anchor ancestors and descendants, reporting inconsistent parent graphs. */
export function sessionTree(
  groups: Map<string, SessionFile[]>,
  anchors: string[],
  peerRefs: string[],
  note: Note,
) {
  const aliases = new Map<string, Set<string>>();
  const aliasKey = (ref: string) => (isSessionUuid(ref) ? ref.toLowerCase() : ref);
  for (const [id, files] of groups) {
    const refs = files.flatMap(({ alias }) => (alias ? [alias] : []));
    if (isSessionUuid(id)) refs.push(id);
    for (const ref of refs) {
      const key = aliasKey(ref);
      const matches = aliases.get(key) ?? new Set<string>();
      matches.add(id);
      aliases.set(key, matches);
    }
  }

  /** Resolve an alias only when it identifies one captured session. */
  function canonical(ref: string) {
    if (groups.has(ref)) return ref;
    const matches = aliases.get(aliasKey(ref));
    return matches?.size === 1 ? matches.values().next().value! : ref;
  }
  const roots = new Set<string>();
  const direct = new Set(anchors.map(canonical));
  const foreign = new Set(
    peerRefs.flatMap((ref) => {
      const matches = aliases.get(aliasKey(ref));
      return !groups.has(ref) && matches && matches.size > 1 ? [...matches] : [canonical(ref)];
    }),
  );
  const parents = new Map<string, string>();
  const children = new Map<string, string[]>();
  const diagnostics = new Map<string, string>();
  const unresolved = new Map<string, Set<string>>();
  for (const [id, files] of groups) {
    const candidates = new Set(files.flatMap(({ parentRefs }) => parentRefs.map(canonical)));
    const parent = candidates.values().next().value;
    if (!parent) continue;
    if (candidates.size > 1 || files.some(({ parentRefs }) => !parentRefs.length)) {
      diagnostics.set(id, "Conflicting rollout parent threads");
      unresolved.set(id, candidates);
    } else if (!groups.has(parent)) {
      diagnostics.set(id, "Missing parent thread");
    } else {
      parents.set(id, parent);
      const descendants = children.get(parent) ?? [];
      descendants.push(id);
      children.set(parent, descendants);
    }
  }

  const selected = new Set<string>();
  const boundary = (id: string) =>
    foreign.has(id) &&
    !direct.has(id) &&
    (groups.get(id)?.some(({ subagent, parent }) => subagent || parent) ?? false);
  for (const anchor of anchors) {
    let id: string | undefined = canonical(anchor);
    if (!groups.has(id)) {
      note(
        aliases.has(aliasKey(anchor))
          ? "Session anchor is ambiguous"
          : "Session anchor has no matching rollout",
      );
      continue;
    }
    const visited = new Set<string>();
    while (id && !boundary(id)) {
      if (visited.has(id)) {
        note("Cycle in rollout parent threads");
        break;
      }
      if (selected.has(id)) break;
      selected.add(id);
      visited.add(id);
      const parent: string | undefined = parents.get(id);
      if (!parent || boundary(parent)) roots.add(id);
      id = parent;
    }
  }
  if (roots.size > 1) note("Multiple rollout roots");
  for (const id of selected)
    for (const child of children.get(id) ?? []) if (!boundary(child)) selected.add(child);

  // Retain a conflicting capture as an unlinked node only when its known parent
  // candidates all belong to the proven selection. It cannot bring in descendants.
  const unlinked: string[] = [];
  for (const [id, candidates] of unresolved) {
    if (selected.has(id) || boundary(id)) continue;
    const refs = [...candidates];
    if (
      refs.some((ref) => selected.has(ref)) &&
      refs.every(
        (ref) => selected.has(ref) || (!groups.has(ref) && !aliases.has(aliasKey(ref)) && !foreign.has(ref)),
      )
    )
      unlinked.push(id);
  }
  for (const id of unlinked) selected.add(id);
  for (const id of selected) {
    const diagnostic = diagnostics.get(id);
    if (diagnostic) note(diagnostic);
  }
  return {
    sessions: [...selected].sort().map((id) => ({ id, files: groups.get(id)! })),
    roots,
    parents,
    canonical,
  };
}

/** Resolve archived parent links within the final capture set, with no ambiguous public ID or cycle. */
export function archivedParents(
  written: Map<string, { files: SessionFile[]; session: { session_id: string } }>,
  canonical: (ref: string) => string,
) {
  const publicCounts = new Map<string, number>();
  for (const { session } of written.values()) {
    const { session_id } = session;
    publicCounts.set(session_id, (publicCounts.get(session_id) ?? 0) + 1);
  }
  const parents = new Map<string, string>();
  for (const [id, { files }] of written) {
    if (files.some((file) => !file.parentRefs.length)) continue;
    const candidates = new Set(files.flatMap(({ parentRefs }) => parentRefs.map(canonical)));
    const parent = candidates.values().next().value;
    if (candidates.size === 1 && parent && written.has(parent)) parents.set(id, parent);
  }
  const checked = new Set<string>();
  for (const id of parents.keys()) {
    const chain = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor !== undefined && !checked.has(cursor)) {
      if (chain.has(cursor)) {
        let member = cursor;
        do {
          const next = parents.get(member)!;
          parents.delete(member);
          member = next;
        } while (member !== cursor);
        break;
      }
      chain.add(cursor);
      cursor = parents.get(cursor);
    }
    for (const member of chain) checked.add(member);
  }
  const result = new Map<string, string>();
  for (const [id, parent] of parents) {
    const publicParent = written.get(parent)!.session.session_id;
    if (publicParent.trim() && publicCounts.get(publicParent) === 1) result.set(id, publicParent);
  }
  return result;
}
