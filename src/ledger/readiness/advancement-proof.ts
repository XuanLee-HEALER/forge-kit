import { isOid } from "../../git/git";
import { gitRangePaths, isGitAncestor, readGitRangeChanges, resolveGitCommit } from "../../git/range-changes";
import { matchesGlob } from "../../shared/path";
import {
  type TaskReadAccess,
  canonicalJson,
  computeEntryHash,
  type EventRecord,
  type TaskRecord,
  type TaskRepoRecord,
} from "../base/types";
import { nativeReviewReceipts, proveNativeReview } from "./advancement-native-review";
import type { AdvanceDiffStat, AdvancePayload, EvidenceAdvancement } from "../advancement-facts/projection";
import { eventPayload, receiptRules, type ReceiptRuleContext } from "./advancement-receipts";
import { auditIndependentFullReceipt } from "../domain-queries/incremental-verification";

export const advancementEventType = "EVIDENCE_ADVANCED";

type ValidAdvance = { payload: AdvancePayload; root: EventRecord };

/** Keep malformed events visible, with only their recoverable provenance fields. */
export function projectAdvancement(
  event: EventRecord,
  valid: boolean,
  invalid_reason?: string,
): EvidenceAdvancement {
  const p = eventPayload<AdvancePayload>(event);
  return {
    seq: event.seq,
    task_id: event.task_id,
    repo: event.repo,
    branch: event.branch,
    sha: event.sha,
    kind: typeof p.kind === "string" ? p.kind : undefined,
    freeze_seq: typeof p.freeze_seq === "number" ? p.freeze_seq : undefined,
    policy: p.policy,
    carried_from_sha: typeof p.carried_from_sha === "string" ? p.carried_from_sha : undefined,
    carried_from_seq: typeof p.carried_from_seq === "number" ? p.carried_from_seq : undefined,
    root_receipt_seq: typeof p.root_receipt_seq === "number" ? p.root_receipt_seq : undefined,
    check_seq: typeof p.check_seq === "number" ? p.check_seq : undefined,
    reason: typeof p.reason === "string" ? p.reason : undefined,
    diff_files: Array.isArray(p.diff_files)
      ? p.diff_files.filter((path) => typeof path === "string")
      : undefined,
    diff_stat: p.diff_stat,
    valid,
    accepted: false,
    ...(invalid_reason && { invalid_reason }),
  };
}

/** Evaluate one consistent task snapshot in ascending event order, reusing fixed Git and receipt facts. */
export function advancementProof(
  ctx: ReceiptRuleContext & { ledger: TaskReadAccess; task: Pick<TaskRecord, "verification_depth"> },
  attachment: TaskRepoRecord,
  dir: string,
  live: string,
  events: EventRecord[],
) {
  const { specState, instance, task } = ctx;
  const scope = (event: EventRecord) => event.repo === attachment.repo && event.branch === attachment.branch;
  const history = events.filter(scope);
  let attachmentSeq = 0;
  let attachedBase: string | undefined;
  for (const event of history) {
    if (event.event_type === "REPO_DETACHED") {
      attachedBase = undefined;
      attachmentSeq = 0;
    } else if (event.event_type === "REPO_ATTACHED") {
      const { base_sha } = eventPayload<{ base_sha: string }>(event);
      if (!attachmentSeq || base_sha !== attachedBase) attachmentSeq = event.seq;
      attachedBase = base_sha;
    }
  }
  const snapshot = new Map(events.map((event) => [event.seq, event]));
  const maxSeq = events.at(-1)?.seq ?? 0;
  const integrity = new Map<number, boolean>();
  function intact(event: EventRecord) {
    const cached = integrity.get(event.seq);
    if (cached !== undefined) return cached;
    const predecessor = event.seq > 1 ? snapshot.get(event.seq - 1)?.entry_hash : "GENESIS";
    const result = event.prev_hash === predecessor && computeEntryHash(event) === event.entry_hash;
    integrity.set(event.seq, result);
    return result;
  }
  const rules = receiptRules(ctx, dir, attachmentSeq, attachment.base_sha);
  const reviewReceipts = nativeReviewReceipts(
    history.filter((event) => event.seq > attachmentSeq),
    specState,
    ctx.ledger,
  );
  const prior = new Map<number, ValidAdvance>();
  const receipts = new Map<string, EventRecord[]>();
  const parsed = new Map<
    number,
    ReturnType<
      typeof eventPayload<{
        kind?: string;
        status?: string;
      }>
    >
  >();
  for (const event of history) {
    if (!event.sha || (event.event_type !== advancementEventType && event.event_type !== "EVIDENCE_CAPTURED"))
      continue;
    const payload = eventPayload<{ kind?: string; status?: string }>(event);
    if (typeof payload.kind !== "string") continue;
    const key = event.sha + ":" + payload.kind;
    const set = receipts.get(key) ?? [];
    set.push(event);
    receipts.set(key, set);
    parsed.set(event.seq, payload);
  }
  const ancestry = new Map<string, boolean>();
  const commits = new Map<string, string>();
  const differences = new Map<string, { diff_files: string[]; diff_stat: AdvanceDiffStat }>();
  const reviews = new Map<string, string | null>();
  const failures = new Map<string, number[]>();

  function commit(value: string) {
    const cached = commits.get(value);
    if (cached) return cached;
    const resolved = resolveGitCommit(dir, value);
    commits.set(value, resolved);
    return resolved;
  }

  function ancestor(older: string, newer: string) {
    const key = older + ".." + newer;
    const cached = ancestry.get(key);
    if (cached !== undefined) return cached;
    const result = isGitAncestor(dir, commit(older), commit(newer));
    ancestry.set(key, result);
    return result;
  }

  function difference(from: string, to: string) {
    const key = from + ".." + to;
    const cached = differences.get(key);
    if (cached) return cached;
    const entries = readGitRangeChanges(dir, from, to);
    const diff_stat: AdvanceDiffStat = { files: entries.length, added: 0, deleted: 0, binary: 0 };
    for (const { added, deleted } of entries) {
      diff_stat.added += added ?? 0;
      diff_stat.deleted += deleted ?? 0;
      if (added === null || deleted === null) diff_stat.binary++;
    }
    const value = { diff_files: gitRangePaths(entries), diff_stat };
    differences.set(key, value);
    return value;
  }

  function matchesReview(base: string, to: string, through: number) {
    const key = to + ":" + through;
    if (!reviews.has(key)) {
      let error: string | null = null;
      try {
        proveNativeReview(
          reviewReceipts,
          { base, head: to, live },
          attachment,
          instance?.review?.value,
          task.verification_depth,
          difference(base, to).diff_files,
          ancestor,
          through,
        );
      } catch (failure) {
        error = errorMessage(failure);
      }
      reviews.set(key, error);
    }
    const error = reviews.get(key);
    if (error) throw new Error(error + "; record an independent review pass");
  }

  function facts(from: string, to: string, through: number) {
    if (specState.state !== "FROZEN" || !specState.freeze_seq || specState.drift_detected)
      throw new Error(
        "a current FROZEN specification without drift is required; resolve drift or freeze the specification",
      );
    if (!attachment.base_sha) throw new Error("missing task attachment baseline; correct the attachment");
    const base = commit(attachment.base_sha);
    if (from === to || !ancestor(base, from) || !ancestor(from, to) || !ancestor(to, live))
      throw new Error(`${from} must be a strict ancestor of ${to} within the attached task branch`);
    matchesReview(base, to, through);
    if (through !== maxSeq) matchesReview(base, to, maxSeq);
    const diff = difference(from, to);
    for (const glob of rules.non_advanceable_globs) {
      const path = diff.diff_files.find((candidate) =>
        matchesGlob(candidate, glob, true, { matchNewlines: true }),
      );
      if (path !== undefined)
        throw new Error(
          `non-advanceable glob ${JSON.stringify(glob)} matches ${JSON.stringify(path)}; collect fresh evidence`,
        );
    }
    return { ...diff, freeze_seq: specState.freeze_seq };
  }

  function realFailures(kind: string, sha: string) {
    const key = sha + ":" + kind;
    const cached = failures.get(key);
    if (cached) return cached;
    const result = (receipts.get(key) ?? []).flatMap((event) => {
      const payload = parsed.get(event.seq)!;
      return event.event_type === "EVIDENCE_CAPTURED" && rules.isFailure(event, payload, kind)
        ? [event.seq]
        : [];
    });
    failures.set(key, result);
    return result;
  }

  /** Pick the latest admissible source as of the published snapshot, respecting any later failures. */
  function source(kind: string, from: string, to: string, through: number, audit: boolean) {
    const candidates = receipts.get(from + ":" + kind) ?? [];
    const fails = realFailures(kind, from);
    const lastFailure = fails.at(-1) ?? 0;
    let invalidPolicy: unknown;
    const before = (to === ctx.params.head_sha ? maxSeq : through) + 1;
    // An independently passing target already owns its verification gate. Preserve the
    // explicit advancement record without treating an invalidated batch as current evidence.
    const targetPassed =
      kind === "verify" &&
      (receipts.get(to + ":verify") ?? []).some((target) => {
        if (target.event_type !== "EVIDENCE_CAPTURED" || target.seq > through || !intact(target))
          return false;
        try {
          return !!rules.passPolicy(target, parsed.get(target.seq)!, kind, to, before);
        } catch {
          return false;
        }
      });
    for (let index = candidates.length - 1; index >= 0; index--) {
      const event = candidates[index];
      if (event.seq > through) continue;
      if (event.seq <= lastFailure)
        throw new Error(`source ${from} has later ${kind} failure #${lastFailure}; collect fresh evidence`);
      const carried = prior.get(event.seq);
      const root = event.event_type === advancementEventType ? carried?.root : event;
      if (!root || !intact(root)) continue;
      const kindPayload = parsed.get(root.seq)!;
      try {
        if (carried && !rules.passPolicy(root, kindPayload, kind, from, targetPassed ? root.seq + 1 : before))
          continue;
        const policy = rules.passPolicy(
          root,
          kindPayload,
          kind,
          to,
          targetPassed ? root.seq + 1 : before,
          audit && !carried ? auditIndependentFullReceipt : undefined,
        );
        if (policy) return { event, root, policy };
      } catch (error) {
        invalidPolicy ??= error;
      }
    }
    if (invalidPolicy) throw invalidPolicy;
    throw new Error(`no eligible ${kind} pass for source ${from}; collect fresh evidence`);
  }

  function assertTarget(kind: string, to: string, through: number, eventSeq?: number) {
    const fails = realFailures(kind, to);
    const lastFailure = fails.at(-1);
    if (!lastFailure) return;
    if (eventSeq !== undefined && lastFailure > eventSeq)
      throw new Error(`target ${to} has later ${kind} failure #${lastFailure}; collect fresh evidence`);
    if (lastFailure > through) return;
    const realPass = (receipts.get(to + ":" + kind) ?? []).some(
      (event) =>
        event.event_type === "EVIDENCE_CAPTURED" &&
        event.seq > lastFailure &&
        event.seq <= through &&
        intact(event) &&
        rules.resolvesFailure(
          event,
          parsed.get(event.seq)!,
          kind,
          to,
          (to === ctx.params.head_sha ? maxSeq : through) + 1,
        ),
    );
    if (!realPass)
      throw new Error(`target ${to} has unresolved ${kind} failure #${lastFailure}; collect fresh evidence`);
  }

  function candidate(
    kind: string,
    from: string,
    to: string,
    reason: string,
    through: number,
    index: number,
    eventSeq?: number,
  ) {
    rules.assertKind(kind);
    const range = facts(from, to, through);
    const { event, root, policy } = source(kind, from, to, through, eventSeq === undefined);
    assertTarget(kind, to, through, eventSeq);
    return {
      root,
      payload: {
        ...range,
        kind,
        policy,
        carried_from_sha: from,
        carried_from_seq: event.seq,
        root_receipt_seq: root.seq,
        check_seq: through,
        batch_index: index,
        reason,
      },
    };
  }

  function evaluate(event: EventRecord) {
    const p = eventPayload<AdvancePayload>(event);
    const { kind, carried_from_sha: from, check_seq: through, batch_index: index, reason } = p;
    if (
      !event.sha ||
      !isOid(event.sha) ||
      typeof from !== "string" ||
      !isOid(from) ||
      typeof kind !== "string" ||
      typeof reason !== "string" ||
      !reason.trim() ||
      reason !== reason.trim() ||
      event.actor !== "agent" ||
      !positiveSequence(through) ||
      !Number.isSafeInteger(index) ||
      index === undefined ||
      index < 0 ||
      through + index + 1 !== event.seq ||
      through < attachmentSeq ||
      !snapshot.has(through) ||
      !positiveSequence(p.carried_from_seq) ||
      p.carried_from_seq > through ||
      !positiveSequence(p.root_receipt_seq) ||
      p.root_receipt_seq > p.carried_from_seq
    )
      throw new Error(
        "invalid advancement binding or check_seq; correct the binding or collect fresh evidence",
      );

    for (let seq = through + 1; seq < event.seq; seq++) {
      const sibling = snapshot.get(seq);
      const value = sibling && eventPayload<AdvancePayload>(sibling);
      if (
        !sibling ||
        sibling.event_type !== advancementEventType ||
        !scope(sibling) ||
        sibling.sha !== event.sha ||
        sibling.actor !== event.actor ||
        sibling.session_id !== event.session_id ||
        value?.check_seq !== through ||
        value.batch_index !== seq - through - 1 ||
        value.reason !== reason ||
        value.kind === kind
      )
        throw new Error("invalid advancement batch or check_seq; retry after checking the ledger");
    }
    if (p.freeze_seq !== specState.freeze_seq)
      throw new Error(`freeze changed from #${p.freeze_seq}; collect fresh evidence for the current freeze`);
    const linked = snapshot.get(p.carried_from_seq);
    if (!linked || !scope(linked) || linked.sha !== from || parsed.get(linked.seq)?.kind !== kind)
      throw new Error(`broken source binding #${p.carried_from_seq}; collect fresh evidence`);
    if (!intact(event) || !intact(linked))
      throw new Error(
        `invalid event or source integrity #${event.seq}/#${linked.seq}; collect fresh evidence`,
      );
    if (linked.event_type === advancementEventType && !prior.has(linked.seq))
      throw new Error(`prior advancement #${linked.seq} is invalid; collect fresh evidence`);
    const valid = candidate(kind, from, event.sha, reason, through, index, event.seq);
    if (canonicalJson(p) !== canonicalJson(valid.payload))
      throw new Error(
        "recorded source, root receipt, policy or diff no longer matches; collect fresh evidence",
      );
    prior.set(event.seq, valid);
  }

  const projections = history
    .filter((event) => event.event_type === advancementEventType)
    .map((event) => {
      try {
        evaluate(event);
        return projectAdvancement(event, true);
      } catch (error) {
        return projectAdvancement(event, false, errorMessage(error));
      }
    });
  return { candidate, projections };
}

/** Preserve useful diagnostics from rejected Git, policy and evidence checks. */
export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

/** A ledger sequence is always a positive safe integer. */
export function positiveSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
