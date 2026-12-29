import { sha256Hex } from "../../shared/hash";
import { accountingRoles } from "../../ledger/cost-facts/usage";
import type { Capture } from "./discovery";
import { makeScope, type SessionEvidence, type SessionScope, taskWindow } from "./scope";

type Note = (warning: string) => void;
const knownRoles = new Set<string>(accountingRoles);

type Member = {
  id: string;
  capture: Capture;
  mirrors: Capture[] | null;
  parent: string | null;
  role: string;
  scope: SessionScope;
  authorization: string;
};
type Graph = {
  members: Map<string, Member>;
  canonical: (ref: string) => string | null;
  direct: Set<string>;
};

/** Distinguish the active and archived discovery roots without altering transcript selection. */
export function isActiveCapture(capture: Capture) {
  return !capture.file.path.includes("/archived_sessions/");
}

/** Prefer the current capture, then the most complete copy, with a stable tie break. */
export function preferredCapture(group: Capture[]): Capture {
  return group.sort(
    (a, b) =>
      Number(isActiveCapture(b)) - Number(isActiveCapture(a)) ||
      b.file.size - a.file.size ||
      a.file.path.localeCompare(b.file.path),
  )[0];
}

/** Resolve complete IDs before aliases and suppress relationships that cannot be established uniquely. */
export function authorizeSessions(
  captures: Capture[],
  evidence: SessionEvidence,
  asOf: number,
  note: Note,
): Graph {
  const groups = new Map<string, Capture[]>();
  const aliases = new Map<string, Set<string>>();
  for (const capture of captures) {
    const { id, alias } = capture.meta;
    const group = groups.get(id) ?? [];
    group.push(capture);
    groups.set(id, group);
    if (!alias) continue;
    const refs = aliases.get(alias) ?? new Set<string>();
    refs.add(id);
    aliases.set(alias, refs);
  }

  const canonical = (ref: string) => {
    if (groups.has(ref)) return ref;
    const matches = aliases.get(ref);
    if (matches && matches.size > 1) {
      note("A session alias is ambiguous.");
      return null;
    }
    return matches?.values().next().value ?? ref;
  };

  const parents = new Map<string, string>();
  const children = new Map<string, string[]>();
  const conflictingParents = new Set<string>();
  for (const [id, group] of groups) {
    const refs = new Set(group.flatMap(({ meta }) => (meta.parent ? [meta.parent] : [])));
    const possible = new Set([...refs].map(canonical));
    if (
      possible.size > 1 ||
      refs.has("!conflicting") ||
      (refs.size > 0 && group.some(({ meta }) => !meta.parent))
    ) {
      conflictingParents.add(id);
      note("Conflicting rollout parent threads.");
      continue;
    }
    const parent = possible.values().next().value;
    if (parent && groups.has(parent)) parents.set(id, parent);
    else if (refs.size || group.some(({ meta }) => meta.subagent))
      note("A parent session could not be verified.");
  }

  const visited = new Set<string>();
  for (const id of parents.keys()) {
    const chain = new Set<string>();
    let cursor: string | undefined = id;
    while (cursor && !visited.has(cursor)) {
      if (chain.has(cursor)) {
        note("A cycle was found in the session tree.");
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
    for (const member of chain) visited.add(member);
  }
  for (const [child, parent] of parents) {
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }

  const direct = new Set(evidence.anchors.map(canonical).filter((value): value is string => value !== null));
  const foreignAnchors = new Set(
    evidence.peers.flatMap(({ session_id }) => {
      const id = canonical(session_id);
      return id ? [id] : [...(aliases.get(session_id) ?? [])];
    }),
  );
  const life = new Set([...evidence.lifecycleAnchors].map(canonical));
  const selected = new Set<string>();
  const seen = new Set<string>();
  for (const id of direct) {
    if (!groups.has(id)) note("A session anchor has no matching rollout.");
    let cursor: string | undefined = id;
    while (cursor && groups.has(cursor) && !seen.has(cursor)) {
      if (cursor !== id && foreignAnchors.has(cursor) && parents.has(cursor) && !direct.has(cursor)) break;
      selected.add(cursor);
      seen.add(cursor);
      cursor = parents.get(cursor);
    }
  }
  const { start, end } = taskWindow(evidence.task, asOf);
  const childEligible = (id: string) => {
    const group = groups.get(id)!;
    if (!group.some(({ meta }) => meta.subagent || meta.parent)) return true;
    if (foreignAnchors.has(id) && !direct.has(id)) return false;
    const times = new Set(
      group.map(({ meta }) => meta.started).filter((value): value is string => value !== null),
    );
    if (times.size !== 1) {
      note("A child session start time could not be verified.");
      return false;
    }
    const started = Date.parse(times.values().next().value!);
    return started >= start && started <= end;
  };
  for (const id of selected) if (!childEligible(id)) selected.delete(id);
  for (const id of selected)
    for (const child of children.get(id) ?? []) if (childEligible(child)) selected.add(child);

  const component = new Map<string, string>();
  const root = (id: string) => {
    let cursor = id;
    const path = [];
    while (parents.has(cursor) && !component.has(cursor)) {
      path.push(cursor);
      cursor = parents.get(cursor)!;
    }
    const result = component.get(cursor) ?? cursor;
    for (const item of path) component.set(item, result);
    return result;
  };
  const byRoot = new Map<string, typeof evidence.peers>();
  for (const peer of evidence.peers) {
    const id = canonical(peer.session_id);
    const same = id ? [id] : [...(aliases.get(peer.session_id) ?? [])];
    for (const peerRoot of new Set(same.map(root))) {
      const peers = byRoot.get(peerRoot) ?? [];
      peers.push(peer);
      byRoot.set(peerRoot, peers);
    }
  }
  const roleById = new Map<string, Set<string>>();
  for (const [ref, hints] of evidence.roleHints) {
    const id = canonical(ref);
    if (!id) continue;
    const values = roleById.get(id) ?? new Set<string>();
    for (const hint of hints) values.add(hint);
    roleById.set(id, values);
  }
  const members = new Map<string, Member>();
  for (const id of [...selected].sort()) {
    const group = groups.get(id)!;
    if (group.length > 1) note("Multiple rollout files describe the same session.");
    const capture = preferredCapture(group);
    const roleChoices = new Set<string>();
    for (const { meta } of group)
      for (const value of meta.roles) {
        if (!value) continue;
        const normalized = value.trim().toLowerCase();
        if (knownRoles.has(normalized)) roleChoices.add(normalized);
        else if (knownRoles.has("reviewer-" + normalized)) roleChoices.add("reviewer-" + normalized);
      }
    for (const value of roleById.get(id) ?? [])
      if (value !== "reviewer-quality" || !roleChoices.has("review-controller")) roleChoices.add(value);
    if (roleChoices.size > 1) note("Conflicting rollout roles.");
    let role = roleChoices.values().next().value;
    if (role === "reviewer") role = [...roleChoices].find((value) => value.startsWith("reviewer-")) ?? role;
    const child = group.some(({ meta }) => meta.subagent || meta.parent);
    const parentRef = parents.get(id);
    const parent = parentRef && selected.has(parentRef) ? parentRef : null;
    const peers = byRoot.get(root(id)) ?? [];
    const scope = makeScope(evidence, asOf, peers, [
      id,
      parent,
      child ? capture.meta.started : null,
      capture.meta.alias,
      terminalEvidence(evidence),
    ]);
    if (scope.excluded.length) note("Records in overlapping task windows cannot be attributed.");
    const authorization = sha256Hex(
      JSON.stringify([
        id,
        parent,
        capture.file.path,
        String(capture.file.dev),
        String(capture.file.ino),
        capture.file.chain.map(({ dev, ino }) => [String(dev), String(ino)]),
        evidence.task.created_at,
        evidence.task.closed_at,
        capture.meta.started,
        capture.headerDigest,
        peers.map((peer) => [peer.task_id, peer.session_id, peer.created_at, peer.closed_at]),
      ]),
    );
    members.set(id, {
      id,
      capture,
      mirrors:
        conflictingParents.has(id) && group.length > 1 ? null : group.filter((copy) => copy !== capture),
      parent,
      role: role ?? (child && !life.has(id) ? "other" : "main"),
      scope,
      authorization,
    });
  }
  return { members, canonical, direct };
}

function terminalEvidence(evidence: SessionEvidence) {
  return (
    evidence.task.status === "CLOSED" ||
    evidence.task.status === "CANCELLED" ||
    evidence.task.status === "ABANDONED"
  );
}
