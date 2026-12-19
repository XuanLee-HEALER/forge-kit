import { sha256Hex } from "../../shared/hash";
import { comparable, coreFields, difference, sharedCountersAgree, withMissing } from "./rollout-counters";
import type { Note, Sample } from "./rollout-usage-types";

/** Hash the unchanged session and request identity pair used in archived usage. Missing identity yields null. */
export function usageIdentityKey(session: string, identity?: string) {
  return identity ? sha256Hex(JSON.stringify([session, identity])) : null;
}

/** Compare shared response IDs before request IDs, returning null when neither can establish identity. */
function sameRequest(a: Sample, b: Sample): boolean | null {
  if (a.responseId && b.responseId) return a.responseId === b.responseId;
  if (a.requestId && b.requestId) return a.requestId === b.requestId;
  return null;
}

/** Rank compatible cross-exporter observations by cumulative or per-request evidence. */
function mirrorEvidence(a: Sample, b: Sample) {
  if (
    a.native === b.native ||
    sameRequest(a, b) === false ||
    (a.turn && b.turn && a.turn !== b.turn) ||
    (a.model && b.model && a.model !== b.model && a.modelEpoch !== b.modelEpoch)
  )
    return 0;
  if (comparable(a.total, b.total) && (!a.last || !b.last || sharedCountersAgree(a.last, b.last))) return 2;
  const left = a.last,
    right = b.last;
  if (
    !left ||
    !right ||
    !sharedCountersAgree(left, right) ||
    !coreFields.some((key) => (left[key] ?? 0) > 0 && left[key] === right[key])
  )
    return 0;
  if (!a.total && !b.total) return a.turn === b.turn ? 1 : 0;
  if (a.total && b.total && !comparable(left, right)) return 0;
  // Adjacent exporters can report the same request at different times.
  return (a.turn && a.turn === b.turn) || (a.ts !== null && a.ts === b.ts) ? 1 : 0;
}

/** Enrich the first observation of an identified request unless the replay conflicts with it. */
export function mergeReplay(first: Sample, replay: Sample, note: Note) {
  const sameCounter = first.threadTotal === replay.threadTotal;
  if (
    (sameCounter && first.total && replay.total && !sharedCountersAgree(first.total, replay.total)) ||
    (first.last && replay.last && !sharedCountersAgree(first.last, replay.last))
  ) {
    note("Conflicting duplicate usage record");
    if (replay.placeholder) note("Inconsistent token counters");
    return;
  }
  if (!first.total) {
    first.total = replay.total;
    first.threadTotal = replay.threadTotal;
  } else if (sameCounter) {
    first.total = withMissing(first.total, replay.total);
  }
  first.placeholder ||= replay.placeholder;
  first.last = first.last ? withMissing(first.last, replay.last) : replay.last;
  if (first.turn === replay.turn) first.model ??= replay.model;
}

/** Build the archive identity from a request ID, ordinal, or timestamped cumulative sample in that order. */
export function sampleIdentity(sample: Sample, id = sample.id) {
  const key = id
    ? ["request", id]
    : sample.ordinal !== null
      ? ["ordinal", sample.ordinal]
      : sample.total && sample.ts
        ? ["cumulative", sample.ts, sample.total]
        : null;
  return key ? JSON.stringify(key) : undefined;
}

export type Request = {
  first: Sample;
  native?: Sample;
  event?: Sample;
};

/** Identify the counter coordinate system. Legacy native counters have a different origin from thread totals. */
export function counterSource(sample: Sample) {
  return sample.native ? (sample.threadTotal ? "native" : "legacy") : "event";
}

/** Match native and event observations in order and map capture positions to the deduplicated requests. */
export function alignRequests(samples: Sample[], note: Note) {
  const byId = new Map<string, Sample | null>();
  /** Keep response and request identifiers in separate namespaces when matching mirrors. */
  const requestKeys = (sample: Sample) => [
    sample.responseId && "response:" + sample.responseId,
    sample.requestId && "request:" + sample.requestId,
  ];
  for (const sample of samples) {
    if (sample.native || (!sample.total && !sample.last)) continue;
    for (const key of requestKeys(sample)) if (key) byId.set(key, byId.has(key) ? null : sample);
  }
  const peers = new Map<Sample, Sample>();
  /** Record a bidirectional mirror match and warn when the two observations disagree on shared counters. */
  function pair(a: Sample, b: Sample) {
    peers.set(a, b);
    peers.set(b, a);
    if (a.last && b.last && !sharedCountersAgree(a.last, b.last)) note("Conflicting duplicate usage record");
  }
  for (const sample of samples) {
    if (!sample.native || (!sample.total && !sample.last)) continue;
    for (const key of requestKeys(sample)) {
      const event = key ? byId.get(key) : undefined;
      if (!event || peers.has(event) || sameRequest(sample, event) !== true) continue;
      pair(sample, event);
      break;
    }
  }

  const previousCounter = new Map<ReturnType<typeof counterSource>, Sample>();
  const repeated = new Map<Sample, Sample>();
  const observations: Sample[] = [];
  for (const sample of samples) {
    const source = counterSource(sample);
    const prior = previousCounter.get(source);
    if (sample.total) previousCounter.set(source, sample);
    if (
      prior &&
      comparable(sample.total, prior.total) &&
      !peers.has(sample) &&
      !sample.responseId &&
      !sample.requestId &&
      (!sample.last || (prior.last && sharedCountersAgree(sample.last, prior.last)))
    ) {
      repeated.set(sample, repeated.get(prior) ?? prior);
    } else if (sample.total || sample.last) {
      observations.push(sample);
    }
  }

  const native: Sample[] = [];
  const event: Sample[] = [];
  const eventOrder = new Map<Sample, number>();
  const observationOrder = new Map<Sample, number>();
  for (const [index, sample] of observations.entries()) {
    observationOrder.set(sample, index);
    if (sample.native) native.push(sample);
    else {
      eventOrder.set(sample, event.length);
      event.push(sample);
    }
  }
  type Anchor = { native: Sample; event: Sample };
  /** Constrain candidate pairs between established neighbors and carry forward the latest thread anchor. */
  function matchInOrder(
    find: (
      sample: Sample,
      available: (candidate: Sample) => boolean,
      anchor: Anchor | undefined,
      nextEvent: Sample | undefined,
    ) => Sample | undefined,
  ) {
    let next = event.length;
    const upper = new Array<number>(native.length);
    for (let i = native.length - 1; i >= 0; i--) {
      upper[i] = next;
      const peer = peers.get(native[i]);
      if (peer) next = Math.min(next, eventOrder.get(peer)!);
    }
    let lower = -1;
    let anchor: Anchor | undefined;
    for (const [i, sample] of native.entries()) {
      const previousPeer = peers.get(sample);
      const peer =
        previousPeer ??
        find(
          sample,
          (candidate) => {
            const index = eventOrder.get(candidate);
            return index !== undefined && !peers.has(candidate) && index > lower && index < upper[i];
          },
          anchor,
          event[lower + 1],
        );
      if (!peer) continue;
      if (!previousPeer) pair(sample, peer);
      lower = Math.max(lower, eventOrder.get(peer)!);
      if (sample.threadTotal && sample.total && peer.total) anchor = { native: sample, event: peer };
    }
  }

  /** Index unique cumulative fingerprints, marking duplicate fingerprints as ambiguous. */
  function byTotals(source: Sample[]) {
    const byTotal = new Map<string, Sample | null>();
    /** Fingerprint a cumulative observation with an optional turn to distinguish repeated totals. */
    const key = (sample: Sample, turn: string | null) =>
      JSON.stringify([...coreFields.map((field) => sample.total![field]), turn]);
    for (const sample of source) {
      if (peers.has(sample) || !sample.total || coreFields.some((field) => sample.total![field] === null))
        continue;
      for (const turn of sample.turn ? [sample.turn, null] : [null]) {
        const fingerprint = key(sample, turn);
        byTotal.set(fingerprint, byTotal.has(fingerprint) ? null : sample);
      }
    }
    return (sample: Sample) =>
      sample.total
        ? ((sample.turn ? byTotal.get(key(sample, sample.turn)) : undefined) ??
          byTotal.get(key(sample, null)))
        : undefined;
  }

  // Reserve unique cumulative matches before a nearby request with the same
  // single-call usage can consume either observation. A counter offset can
  // also make a later request's total coincide with the current one.
  const neighbors = (sample: Sample) => {
    const index = observationOrder.get(sample)!;
    return [observations[index - 1], observations[index + 1]];
  };
  const deferredStrong = new Map<Sample, Sample>();
  const findEvent = byTotals(event),
    findNative = byTotals(native);
  matchInOrder((sample, available) => {
    const candidate = findEvent(sample);
    if (
      !candidate ||
      !available(candidate) ||
      findNative(candidate) !== sample ||
      mirrorEvidence(sample, candidate) !== 2
    )
      return undefined;
    const alternativeEvents = neighbors(sample).filter(
      (peer) => peer && peer !== candidate && available(peer) && mirrorEvidence(sample, peer),
    );
    const alternativeNative = neighbors(candidate).filter(
      (peer) => peer && peer !== sample && !peers.has(peer) && mirrorEvidence(candidate, peer),
    );
    const earlier = (a: Sample, b: Sample) => observationOrder.get(a)! < observationOrder.get(b)!;
    if (
      alternativeEvents.some((event) =>
        alternativeNative.some((native) => earlier(event, candidate) === earlier(sample, native)),
      )
    ) {
      deferredStrong.set(sample, candidate);
      return undefined;
    }
    return candidate;
  });

  matchInOrder((sample, available, anchor, nextEvent) => {
    /** Reject nearby matches whose event advance exceeds the established thread advance. */
    function compatible(candidate: Sample) {
      if (
        !candidate ||
        deferredStrong.get(sample) === candidate ||
        !available(candidate) ||
        !mirrorEvidence(sample, candidate)
      )
        return false;
      const threadAdvance =
        anchor && sample.threadTotal && sample.total && difference(sample.total, anchor.native.total!);
      const eventAdvance = anchor && candidate.total && difference(candidate.total, anchor.event.total!);
      return (
        !threadAdvance ||
        !eventAdvance ||
        !coreFields.some(
          (key) =>
            threadAdvance[key] !== null &&
            eventAdvance[key] !== null &&
            eventAdvance[key]! > threadAdvance[key]!,
        )
      );
    }
    const candidates = neighbors(sample).filter(compatible);
    if (candidates.length > 1) {
      note("Conflicting duplicate usage record");
      return undefined;
    }
    if (candidates.length) return candidates[0];
    // Delayed writers can emit the next pair in two batches. Only the next
    // in-order event with the same explicit turn and a proved advance qualifies.
    if (
      !anchor ||
      !nextEvent ||
      !sample.explicitTurn ||
      !nextEvent.explicitTurn ||
      sample.turn !== nextEvent.turn ||
      !sample.threadTotal ||
      !sample.total ||
      !nextEvent.total ||
      !comparable(sample.last, nextEvent.last) ||
      !compatible(nextEvent)
    )
      return undefined;
    if (neighbors(nextEvent).some((peer) => peer && !peers.has(peer) && mirrorEvidence(peer, nextEvent)))
      return undefined;
    const advance = difference(nextEvent.total, anchor.event.total!);
    const threadAdvance = difference(sample.total, anchor.native.total!);
    return threadAdvance &&
      coreFields.every((key) => threadAdvance[key] !== null) &&
      comparable(advance, nextEvent.last)
      ? nextEvent
      : undefined;
  });

  const requests: Request[] = [];
  const positions = new Map<Sample, number>();
  for (const sample of samples) {
    const paired = peers.get(sample) ?? repeated.get(sample);
    const position = paired ? positions.get(paired) : undefined;
    if (position !== undefined) {
      positions.set(sample, position);
      if (!repeated.has(sample)) requests[position][sample.native ? "native" : "event"] = sample;
    } else {
      positions.set(sample, requests.length);
      requests.push(sample.native ? { first: sample, native: sample } : { first: sample, event: sample });
    }
  }
  return { requests, positions };
}
