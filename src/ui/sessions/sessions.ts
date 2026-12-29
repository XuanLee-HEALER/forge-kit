import { refreshUiAudits, sessionAuditRefresh } from "../audit-refresh";
import { timestamp } from "../../rollout/rollout-record";
import { priceModelUsage } from "../../ledger/cost/cost-metrics";
import { loadModelsConfig } from "../../workbench/config";
import { notFound, UiError } from "../http/http-error";
import type { Instance } from "../../instance-registry/registry";
import { redactUiValue } from "../../instance-registry/response-redaction";
import {
  discoverArchivedSession,
  discoverSessions,
  revalidateCapture,
  sameCapture,
  type Discovery,
} from "./discovery";
import { authorizeSessions, isActiveCapture, preferredCapture } from "./graph";
import {
  makeScope,
  publicSessionId,
  scopeAllows,
  sessionEvidence,
  type SessionEvidence,
  type SessionScope,
  taskWindow,
  terminalTask,
} from "./scope";
import type { BoundSessionFile } from "./session-file";
import { displayField, safeCount, type SessionNode, sessionStats, sessionUsage } from "./statistics";
import { readSessionSummary } from "./summary";
import { addSubtreeAccounting } from "./subtree-accounting";

export type { SessionNode, SessionUsage } from "./statistics";
export type SessionsResponse = {
  task_id: string;
  source: "live" | "archive" | "mixed";
  sessions: SessionNode[];
  warnings: string[];
};
export type SessionActivity = Pick<
  SessionNode,
  "session_id" | "parent_session_id" | "role" | "model" | "effort" | "tool_calls"
> & {
  phase: SessionNode["status"];
  last_activity_at: string | null;
  milestone: string;
  authorization: string;
};
export type SessionInspection = {
  response: SessionsResponse;
  watchDirectories: string[];
  activities: SessionActivity[];
  discovery?: Discovery;
};
export type AuthorizedSession = { file: BoundSessionFile; scope: SessionScope; warnings: string[] };
const maxWarnings = 32;
const maxResponseBytes = 1024 * 1024;
const maxLiveStatistics = 64;
function instancePricing(root: string) {
  try {
    return loadModelsConfig(root).pricing;
  } catch {
    return undefined;
  }
}
const sessionNotFound = () => notFound(undefined, "session");
const unavailable = () =>
  new UiError(
    404,
    "transcript_unavailable",
    "The session transcript is unavailable. Retry after the session file is available.",
    true,
    "session",
  );

function diagnostics() {
  const warnings = new Set<string>();
  return {
    note: (warning: string) => {
      if (warnings.size < maxWarnings) warnings.add(warning);
    },
    values: () => [...warnings],
  };
}

/** Apply the list envelope's exact byte budget after UI projection of every candidate node. */
function boundedList(response: SessionsResponse): SessionsResponse {
  addSubtreeAccounting(response.sessions);
  const base = Buffer.byteLength(JSON.stringify(redactUiValue({ ...response, sessions: [] })));
  const sessions: SessionNode[] = [];
  let bytes = base + 128; // Space for the truncation diagnostic and the fixed numeric usage fields.
  for (const node of response.sessions) {
    const redacted = redactUiValue(node) as SessionNode;
    redacted.usage = node.usage;
    if (node.subtree && redacted.subtree) redacted.subtree.usage = node.subtree.usage;
    bytes += Buffer.byteLength(JSON.stringify(redacted)) + 1;
    if (bytes > maxResponseBytes) {
      response.warnings = [
        ...response.warnings.slice(0, maxWarnings - 1),
        "The session list reached its size limit.",
      ];
      break;
    }
    sessions.push(node);
  }
  response.sessions = sessions;
  return response;
}

/** Read a static terminal-task projection without resolving the Codex directory. */
function archiveList(instance: Instance, taskId: string, evidence: SessionEvidence): SessionsResponse {
  const { summary, warnings } = readSessionSummary(instance.root, taskId);
  const pricing = instancePricing(instance.root);
  const { start, end } = taskWindow(evidence.task, evidence.captured);
  const ids = new Set(summary?.sessions.map(({ session_id }) => session_id) ?? []);
  const overlapping = new Set<string>();
  for (const peer of evidence.peers) {
    const bounds = taskWindow(peer, evidence.captured);
    if (!(bounds.end < start || bounds.start > end)) overlapping.add(peer.session_id);
  }
  if (summary?.sessions.some((node) => !Object.hasOwn(node, "parent_session_id")))
    warnings.push("Some archived parent relationships are unknown.");
  const sessions = (summary?.sessions ?? [])
    .map((node): SessionNode => {
      const id = node.session_id as string;
      const uncertain =
        summary!.overlaps.length > 0 ||
        overlapping.has(id) ||
        (summary!.shared === true && overlapping.size > 0);
      if (uncertain && !warnings.includes("Archived statistics may cover overlapping task windows."))
        warnings.push("Archived statistics may cover overlapping task windows.");
      const started_at = uncertain ? null : timestamp(node.started_at);
      const ended_at = uncertain ? null : timestamp(node.ended_at);
      const parent = node.parent_session_id;
      return {
        session_id: id,
        parent_session_id: publicSessionId(parent) && parent !== id && ids.has(parent) ? parent : null,
        role: displayField(node.role),
        model: uncertain ? null : displayField(node.model),
        effort: uncertain ? null : displayField(node.effort),
        status: "archived",
        started_at,
        ended_at,
        duration_ms: started_at && ended_at ? safeCount(Date.parse(ended_at) - Date.parse(started_at)) : null,
        turns: uncertain ? null : safeCount(node.turns),
        tool_calls: uncertain ? null : safeCount(node.tool_calls),
        encrypted_count: uncertain ? null : safeCount(node.encrypted_count),
        usage: sessionUsage(uncertain ? null : node.usage),
        estimated_cost_usd:
          !uncertain && node.usage_by_model
            ? priceModelUsage(node.usage_by_model as Parameters<typeof priceModelUsage>[0], pricing)
            : null,
        transcript_available: null,
      };
    })
    .sort((a, b) => a.session_id.localeCompare(b.session_id));

  // Archived links are accepted only when the full relationship stays inside this summary.
  const parents = new Map(sessions.map((session) => [session.session_id, session]));
  const checked = new Set<string>();
  for (const node of sessions) {
    const path = new Set<string>();
    let cursor: SessionNode | undefined = node;
    while (cursor?.parent_session_id && !checked.has(cursor.session_id)) {
      if (path.has(cursor.session_id)) {
        if (!warnings.includes("A cycle was found in the session tree."))
          warnings.push("A cycle was found in the session tree.");
        let next = cursor;
        do {
          const parent = parents.get(next.parent_session_id!)!;
          next.parent_session_id = null;
          next = parent;
        } while (next !== cursor);
        break;
      }
      path.add(cursor.session_id);
      cursor = parents.get(cursor.parent_session_id);
    }
    for (const id of path) checked.add(id);
  }
  return boundedList({ task_id: taskId, source: "archive", sessions, warnings });
}

/** Read an active snapshot plus the physical directories and activity eligible for observation. */
export function inspectSessions(
  instance: Instance,
  taskId: string,
  refresh?: string | null,
  previous?: SessionInspection,
  arm?: (directories: string[]) => void,
): SessionInspection {
  const evidence = sessionEvidence(instance, taskId);
  if (!arm && (evidence.task.status === "CLOSED" || evidence.task.status === "HANDED_OFF"))
    refreshUiAudits(instance.root, [taskId]);
  if (terminalTask(evidence.task))
    return {
      response: arm
        ? { task_id: taskId, source: "archive", sessions: [], warnings: [] }
        : archiveList(instance, taskId, evidence),
      watchDirectories: [],
      activities: [],
    };
  const { note, values } = diagnostics();
  const discovery = discoverSessions(
    evidence,
    evidence.captured,
    note,
    refresh && previous?.discovery ? { path: refresh, previous: previous.discovery } : undefined,
    arm,
  );
  const { captures, directories } = discovery;
  const { members, direct } = authorizeSessions(
    discovery.limited ? [] : captures,
    evidence,
    evidence.captured,
    note,
  );
  if (!evidence.anchors.length) note("The task has no known session anchors.");
  if (!members.size) note("No matching rollout sessions were available.");
  const stats = new Map<string, ReturnType<typeof sessionStats>>();
  const pricing = instancePricing(instance.root);
  const ordered = [...members.values()].sort(
    (a, b) =>
      Number(direct.has(b.id)) - Number(direct.has(a.id)) ||
      Number(b.capture.file.mtime - a.capture.file.mtime) ||
      a.id.localeCompare(b.id),
  );
  const retained = ordered.slice(0, maxLiveStatistics);
  // Reserve one read for each listed session before spending this refresh's budget on mirror copies.
  let filesAvailable = maxLiveStatistics - retained.length;
  for (const { capture, mirrors, id, role, scope } of retained) {
    const eligible = mirrors && mirrors.length <= filesAvailable ? mirrors : null;
    filesAvailable -= eligible?.length ?? 0;
    stats.set(
      id,
      sessionStats(capture.file, capture.headerDigest, id, role, scope, capture.meta.started, note, pricing, {
        primaryActive: isActiveCapture(capture),
        mirrors:
          eligible?.map((mirror) => ({
            file: mirror.file,
            headerDigest: mirror.headerDigest,
            active: isActiveCapture(mirror),
          })) ?? null,
      }),
    );
  }
  if (ordered.length > maxLiveStatistics)
    note("Some session statistics are not retained in the active index.");
  const activities: SessionActivity[] = [];
  const sessions: SessionNode[] = [];
  for (const { id, role, capture, parent, scope, authorization } of members.values()) {
    const observed = stats.get(id);
    const node: SessionNode = {
      session_id: id,
      parent_session_id: parent,
      role,
      ...(observed?.stats ?? {
        model: null,
        effort: null,
        status: "unknown",
        ended_at: null,
        duration_ms: null,
        turns: null,
        tool_calls: null,
        encrypted_count: null,
        usage: sessionUsage(null),
        estimated_cost_usd: null,
        transcript_available: true,
        started_at: scopeAllows(scope, capture.meta.started) ? capture.meta.started : null,
      }),
    };
    sessions.push(node);
    activities.push({
      session_id: id,
      parent_session_id: parent,
      role,
      model: node.model,
      effort: node.effort,
      phase: node.status,
      tool_calls: node.tool_calls,
      last_activity_at: observed?.activity ?? node.started_at,
      authorization,
      milestone: JSON.stringify([
        node.status,
        node.turns,
        node.ended_at,
        node.tool_calls,
        node.usage,
        node.estimated_cost_usd,
      ]),
    });
  }
  return {
    response: boundedList({ task_id: taskId, source: "live", sessions, warnings: values() }),
    watchDirectories: directories,
    activities,
    discovery,
  };
}

/** Select the list data source by task state and return only the public projection. */
export function listSessions(instance: Instance, taskId: string): SessionsResponse {
  return inspectSessions(instance, taskId).response;
}

/** Build terminal authorization from the summary, the selected rollout, and current ledger competition. */
function openArchivedSession(
  instance: Instance,
  taskId: string,
  sessionId: string,
  evidence: SessionEvidence,
  asOf: number,
  { note, values }: ReturnType<typeof diagnostics>,
): AuthorizedSession {
  const { summary } = readSessionSummary(instance.root, taskId, sessionId);
  if (!summary?.sessions.length) throw sessionNotFound();
  const captures = discoverArchivedSession(sessionId, note);
  if (!captures.length) throw unavailable();
  if (captures.length > 1) note("Multiple rollout files describe the same session.");
  const choice = preferredCapture(captures);
  const exact = new Set([sessionId]);
  const related = new Set([sessionId]);
  let child = false;
  for (const { meta } of captures) {
    if (meta.alias) exact.add(meta.alias);
    if (publicSessionId(meta.parent)) related.add(meta.parent);
    child ||= Boolean(meta.parent || meta.subagent);
  }
  if (
    child &&
    evidence.peers.some(({ session_id }) => exact.has(session_id)) &&
    !evidence.anchors.some((id) => exact.has(id))
  )
    throw sessionNotFound();

  const archived = evidence.peers.length ? readSessionSummary(instance.root, taskId).summary : null;
  const nodes = new Map(archived?.sessions.map((node) => [node.session_id as string, node]));
  nodes.set(sessionId, summary.sessions[0]);

  // The current header supplies only the first edge. Follow further links solely from the summary.
  const parentOf = (id: string) => {
    const parent = nodes.get(id)?.parent_session_id;
    return publicSessionId(parent) ? parent : undefined;
  };
  for (const id of related) {
    const parent = parentOf(id);
    if (parent) related.add(parent);
  }
  const relatedPeer = (id: string) => {
    const visited = new Set<string>();
    for (let ref: string | undefined = id; ref && !visited.has(ref); ref = parentOf(ref)) {
      if (exact.has(ref) || related.has(ref)) return true;
      visited.add(ref);
    }
    // Legacy nodes may omit the parent field. A competing anchor in that same archive
    // cannot be placed in a separate component with that evidence alone.
    return (
      nodes.has(id) && [...visited].some((ref) => !Object.hasOwn(nodes.get(ref) ?? {}, "parent_session_id"))
    );
  };
  const historicalPeers = new Set(summary.overlaps);
  const known = new Set(evidence.peers.map(({ task_id }) => task_id));
  const peers = evidence.peers.filter(
    ({ task_id, session_id }) => historicalPeers.has(task_id) || relatedPeer(session_id),
  );
  if (summary.limited || [...historicalPeers].some((id) => !known.has(id)))
    peers.push({ ...evidence.task, session_id: sessionId });
  const scope = makeScope(evidence, asOf, peers, [
    sessionId,
    [...exact].sort(),
    [...related].sort(),
    choice.headerDigest,
    true,
  ]);
  if (scope.excluded.length) note("Records in overlapping task windows cannot be attributed.");
  return { file: choice.file, scope, warnings: values() };
}

/** Recheck task membership, matching metadata and the immutable read binding for one transcript. */
export function openSession(
  instance: Instance,
  taskId: string,
  sessionId: string,
  asOf?: number,
  refresh = sessionAuditRefresh(),
): AuthorizedSession {
  if (!publicSessionId(sessionId)) throw sessionNotFound();
  const evidence = sessionEvidence(instance, taskId);
  const captured = asOf ?? evidence.captured;
  const diagnosticsForRead = diagnostics();
  if (terminalTask(evidence.task)) {
    const authorized = openArchivedSession(
      instance,
      taskId,
      sessionId,
      evidence,
      captured,
      diagnosticsForRead,
    );
    if (evidence.task.status === "CLOSED" && refresh(instance.root, taskId))
      return openArchivedSession(instance, taskId, sessionId, evidence, captured, diagnostics());
    return authorized;
  }
  const { note, values } = diagnosticsForRead;
  const { captures, limited } = discoverSessions(evidence, captured, note);
  if (limited) throw sessionNotFound();
  const graph = authorizeSessions(captures, evidence, captured, note);
  if (graph.canonical(sessionId) !== sessionId) throw sessionNotFound();
  let member = graph.members.get(sessionId);
  if (!member) {
    if (graph.direct.has(sessionId)) throw unavailable();
    throw sessionNotFound();
  }
  const choice = member.capture;
  const verified = revalidateCapture(choice, note);
  if (!verified) throw unavailable();
  if (!sameCapture(choice, verified)) {
    const current = captures.map((capture) => (capture === choice ? verified : capture));
    member = authorizeSessions(current, evidence, captured, note).members.get(sessionId);
    if (member?.capture !== verified) throw sessionNotFound();
  }
  if (evidence.task.status === "HANDED_OFF") refresh(instance.root, taskId);
  return { file: verified.file, scope: member.scope, warnings: values() };
}
