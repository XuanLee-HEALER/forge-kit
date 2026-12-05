import { createHash } from "node:crypto";
import { redactAuditText } from "../shared/redact";
import { object, string, turnId, type RolloutRecord } from "./rollout-record";
import { sumUsage, tokenFields, type TokenField, type Usage } from "./usage";

export { tokenFields } from "./usage";
export type RolloutUsage = Usage;
export type RolloutIncrement = {
  session_id: string;
  role: string;
  model: string | null;
  ts: string | null;
  from_ts?: string;
  identity?: string;
  cumulative?: boolean;
  usage: RolloutUsage;
};

export function usageIdentityKey(session: string, identity?: string) {
  return identity
    ? createHash("sha256")
        .update(JSON.stringify([session, identity]))
        .digest("hex")
    : null;
}

export type MirrorIdentity = {
  current: string;
  first: string | null;
  legacy: string | null;
  firstTs: string;
  nativeTs: string;
  completeTs: string;
};

function emptyUsage(): RolloutUsage {
  return {
    ...Object.fromEntries(tokenFields.map((key) => [key, null])),
    cache_hit_rate: null,
  } as RolloutUsage;
}

function rederive(usage: RolloutUsage): RolloutUsage {
  const total = usage.total_tokens;
  if (
    total !== null &&
    usage.input_tokens === null &&
    usage.output_tokens !== null &&
    total >= usage.output_tokens
  )
    usage.input_tokens = total - usage.output_tokens;
  if (
    total !== null &&
    usage.output_tokens === null &&
    usage.input_tokens !== null &&
    total >= usage.input_tokens
  )
    usage.output_tokens = total - usage.input_tokens;
  const { input_tokens: input, cached_input_tokens: cached, output_tokens: output } = usage;
  usage.uncached_input_tokens = input !== null && cached !== null ? input - cached : null;
  if (
    usage.total_tokens === null &&
    input !== null &&
    output !== null &&
    Number.isSafeInteger(input + output)
  )
    usage.total_tokens = input + output;
  usage.cache_hit_rate = input && cached !== null ? cached / input : null;
  return usage;
}

type Note = (message: string) => void;

function checkedUsage(raw: unknown, note: Note): RolloutUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const source = object(raw);
  if (!tokenFields.some((key) => Object.hasOwn(source, key))) return null;
  const usage = emptyUsage();
  for (const key of tokenFields) {
    if (key === "uncached_input_tokens") continue;
    const value = source[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) usage[key] = value;
    else if (value !== undefined && value !== null) note("Invalid token counter");
  }
  if (!consistent(rederive(usage))) {
    note("Inconsistent token counters");
    return null;
  }
  return usage;
}

function consistent(u: RolloutUsage) {
  const {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: write,
    output_tokens: output,
    reasoning_output_tokens: reasoning,
    total_tokens: total,
  } = u;
  return (
    (input === null || cached === null || cached <= input) &&
    (input === null || write === null || write <= input) &&
    (output === null || reasoning === null || reasoning <= output) &&
    (total === null || ((input === null || input <= total) && (output === null || output <= total))) &&
    (input === null || output === null || total === null || total === input + output)
  );
}

const ioFields = ["input_tokens", "output_tokens"] as const;
const coreFields = [...ioFields, "total_tokens"] as const;
const detailFields = ["cached_input_tokens", "cache_write_input_tokens", "reasoning_output_tokens"] as const;

function comparable(a: RolloutUsage | null, b: RolloutUsage | null) {
  return (
    a !== null &&
    b !== null &&
    coreFields.every((key) => a[key] !== null && a[key] === b[key]) &&
    sharedCountersAgree(a, b)
  );
}

function sharedCountersAgree(a: RolloutUsage, b: RolloutUsage) {
  return tokenFields.every((key) => a[key] === null || b[key] === null || a[key] === b[key]);
}

function withMissing(primary: RolloutUsage, other: RolloutUsage | null) {
  if (!other) return primary;
  const joined = emptyUsage();
  for (const key of tokenFields) joined[key] = primary[key] ?? other[key];
  return consistent(rederive(joined)) ? joined : primary;
}

function difference(current: RolloutUsage, previous: RolloutUsage): RolloutUsage | null {
  const diff = emptyUsage();
  for (const key of tokenFields) {
    if (key === "uncached_input_tokens") continue;
    // A zero parent counter proves that its previously omitted subset was zero.
    const zeroInput =
      (key === "cached_input_tokens" || key === "cache_write_input_tokens") && previous.input_tokens === 0;
    const zeroOutput = key === "reasoning_output_tokens" && previous.output_tokens === 0;
    const start = previous[key] ?? (zeroInput || zeroOutput ? 0 : null),
      end = current[key];
    if (start === null || end === null) continue;
    if (end < start) return null;
    diff[key] = end - start;
  }
  return consistent(rederive(diff)) ? diff : null;
}

type Sample = {
  native: boolean;
  id: string | null;
  responseId: string | null;
  requestId: string | null;
  threadTotal: boolean;
  total: RolloutUsage | null;
  last: RolloutUsage | null;
  model: string | null;
  ts: string | null;
  turn: string | null;
  explicitTurn: boolean;
  turnStart: string | undefined;
  ordinal: number | null;
  modelEpoch: number;
  fresh: boolean;
};

function sameRequest(a: Sample, b: Sample): boolean | null {
  if (a.responseId && b.responseId) return a.responseId === b.responseId;
  if (a.requestId && b.requestId) return a.requestId === b.requestId;
  return null;
}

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

function mergeReplay(first: Sample, replay: Sample, note: Note) {
  const sameCounter = first.threadTotal === replay.threadTotal;
  if (
    (sameCounter && first.total && replay.total && !sharedCountersAgree(first.total, replay.total)) ||
    (first.last && replay.last && !sharedCountersAgree(first.last, replay.last))
  ) {
    note("Conflicting duplicate usage record");
    return;
  }
  if (!first.total) {
    first.total = replay.total;
    first.threadTotal = replay.threadTotal;
  } else if (sameCounter) {
    first.total = withMissing(first.total, replay.total);
  }
  first.last = first.last ? withMissing(first.last, replay.last) : replay.last;
  if (first.turn === replay.turn) first.model ??= replay.model;
}

function positiveUsage(usage: RolloutUsage) {
  return tokenFields.some((field) => (usage[field] ?? 0) > 0);
}

function reconcileSpan(
  budget: RolloutUsage,
  requests: RolloutIncrement[],
  span: RolloutIncrement,
  note: Note,
): RolloutIncrement[] {
  if (!requests.length) return [{ ...span, usage: budget }];
  const assigned = requests.map((request) => ({ ...request, usage: { ...request.usage } }));
  const fieldSum = (key: TokenField) => assigned.reduce((sum, entry) => sum + (entry.usage[key] ?? 0), 0);
  if (coreFields.some((key) => budget[key] !== null && fieldSum(key) > budget[key]!)) {
    note("Cumulative usage conflicts with request records");
    return [{ ...span, usage: budget }];
  }
  const missing = (key: TokenField) => assigned.filter((entry) => entry.usage[key] === null);
  const fill = (request: RolloutIncrement, key: TokenField, value: number) => {
    const usage = rederive({ ...request.usage, [key]: value });
    if (consistent(usage)) request.usage = usage;
  };
  for (const key of coreFields) {
    if (budget[key] !== null && fieldSum(key) === budget[key])
      for (const request of missing(key)) fill(request, key, 0);
  }
  const covered = ioFields.every(
    (key) => budget[key] !== null && missing(key).length === 0 && fieldSum(key) === budget[key],
  );
  for (const key of detailFields) {
    const limit = budget[key];
    if (limit === null) continue;
    if (fieldSum(key) > limit) {
      note("Cumulative usage conflicts with request token components");
      for (const request of assigned) request.usage[key] = null;
      continue;
    }
    const remaining = limit - fieldSum(key);
    const absent = missing(key);
    if (remaining === 0) {
      for (const request of absent) fill(request, key, 0);
    } else if (covered && absent.length === 1) {
      fill(absent[0], key, remaining);
    }
  }
  for (const request of assigned) rederive(request.usage);
  const remaining = emptyUsage();
  for (const key of tokenFields) {
    const total = budget[key];
    if (total !== null && total > fieldSum(key)) remaining[key] = total - fieldSum(key);
  }
  if (positiveUsage(remaining)) {
    note("Cumulative usage includes unallocated token components");
    assigned.push({ ...span, usage: remaining });
  }
  return assigned;
}

export function rolloutUsage(
  records: RolloutRecord[],
  session_id: string,
  role: string,
  note: Note,
  onMirror?: (mirror: MirrorIdentity) => void,
) {
  const samples: Sample[] = [];
  const identified = { native: new Map<string, Sample>(), event: new Map<string, Sample>() };
  const contexts = new Map<string, { model: string | null; effort: string | null }>();
  const turnStarts = new Map<string, string>();
  const models = new Set<string>();
  const efforts = new Set<string>();
  let context: { model: string | null; effort: string | null } = { model: null, effort: null };
  let latestTurn: string | null = null;
  let lastObservedModel: string | null = null;
  let modelEpoch = 0;
  let fresh = false;
  for (const record of records) {
    const { type, payload, ts } = record;
    const kind = string(payload.type);
    const turn = turnId(payload);
    if (type === "session_meta") fresh = true;
    if (type === "rollout_gap") fresh = false;
    if (
      type === "turn_context" ||
      type === "session_meta" ||
      (type === "event_msg" && kind === "thread_settings_applied")
    ) {
      const settings = type === "event_msg" ? object(payload.thread_settings) : payload;
      const model: string | null = string(settings.model) ?? lastObservedModel;
      const effort =
        string(settings.effort) ??
        string(settings.reasoning_effort) ??
        (type === "turn_context" ? null : context.effort);
      if (model !== context.model) modelEpoch++;
      context = { model, effort };
      if (turn) contexts.set(turn, context);
      if (model) {
        models.add(model);
        lastObservedModel = model;
      }
      if (effort) efforts.add(effort);
    }
    if (
      type === "turn_context" ||
      (type === "event_msg" && ["task_started", "turn_started"].includes(kind ?? ""))
    ) {
      if (turn) {
        latestTurn = turn;
        if (ts && !turnStarts.has(turn)) turnStarts.set(turn, ts);
        if (!contexts.has(turn)) contexts.set(turn, context);
      }
    }
    const native = type === "token_usage_record" || (type === "event_msg" && kind === "token_usage_record");
    if (!native && type !== "token_count" && !(type === "event_msg" && kind === "token_count")) continue;
    if (native && string(payload.thread_id) && payload.thread_id !== session_id) continue;
    const info = object(payload.info);
    const threadTotal = native && payload.thread_token_usage != null;
    const total = checkedUsage(
      native
        ? (payload.thread_token_usage ?? payload.total_token_usage ?? info.total_token_usage)
        : (info.total_token_usage ?? payload.total_token_usage),
      note,
    );
    const last = checkedUsage(
      native
        ? (payload.usage ?? payload.last_token_usage ?? info.last_token_usage)
        : (info.last_token_usage ?? payload.last_token_usage),
      note,
    );
    if (!total && !last) continue;
    const sampleTurn = turn ?? latestTurn;
    const model =
      string(payload.model) ?? (sampleTurn ? contexts.get(sampleTurn)?.model : null) ?? lastObservedModel;
    if (string(payload.model)) {
      if (model !== lastObservedModel) modelEpoch++;
      context = { ...context, model };
      lastObservedModel = model;
      if (sampleTurn) contexts.set(sampleTurn, { model, effort: contexts.get(sampleTurn)?.effort ?? null });
    }
    const effort = string(payload.effort);
    if (model) models.add(model);
    if (effort) efforts.add(effort);
    const responseId = string(payload.response_id),
      requestId = string(payload.request_id);
    const id = responseId ?? requestId ?? string(payload.event_id) ?? string(payload.id);
    const sample: Sample = {
      native,
      id,
      responseId,
      requestId,
      threadTotal,
      total,
      last,
      model,
      ts,
      turn: sampleTurn,
      explicitTurn: turn !== null,
      turnStart: sampleTurn ? turnStarts.get(sampleTurn) : undefined,
      modelEpoch,
      fresh,
      ordinal: record.ordinal,
    };
    const source = native ? identified.native : identified.event;
    const first = id ? source.get(id) : undefined;
    if (first) mergeReplay(first, sample, note);
    else {
      samples.push(sample);
      if (id) source.set(id, sample);
    }
  }

  const mixed = samples.length > 1 && samples.some((sample) => sample.native !== samples[0].native);
  const increments = mixed
    ? mixedIncrements(samples, session_id, role, note, onMirror)
    : singleStreamIncrements(samples, session_id, role, note);
  for (const increment of increments)
    if (!increment.model && positiveUsage(increment.usage)) note("Actual model is missing for usage");
  if (!increments.length) note("Token usage is missing");
  return {
    increments,
    usage: sumUsage(increments.map((increment) => increment.usage)),
    model: [...models],
    effort: [...efforts],
  };
}

function sampleIdentity(sample: Sample, id = sample.id) {
  const key = id
    ? ["request", id]
    : sample.ordinal !== null
      ? ["ordinal", sample.ordinal]
      : sample.total && sample.ts
        ? ["cumulative", sample.ts, sample.total]
        : null;
  return key ? JSON.stringify(key) : undefined;
}

type Request = {
  first: Sample;
  native?: Sample;
  event?: Sample;
};

function counterSource(sample: Sample) {
  return sample.native ? (sample.threadTotal ? "native" : "legacy") : "event";
}

function alignRequests(samples: Sample[], note: Note) {
  const byId = new Map<string, Sample | null>();
  const requestKeys = (sample: Sample) => [
    sample.responseId && "response:" + sample.responseId,
    sample.requestId && "request:" + sample.requestId,
  ];
  for (const sample of samples) {
    if (sample.native) continue;
    for (const key of requestKeys(sample)) if (key) byId.set(key, byId.has(key) ? null : sample);
  }
  const peers = new Map<Sample, Sample>();
  function pair(a: Sample, b: Sample) {
    peers.set(a, b);
    peers.set(b, a);
    if (a.last && b.last && !sharedCountersAgree(a.last, b.last)) note("Conflicting duplicate usage record");
  }
  for (const sample of samples) {
    if (!sample.native) continue;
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
    } else {
      observations.push(sample);
    }
  }

  const native = observations.filter((sample) => sample.native);
  const event = observations.filter((sample) => !sample.native);
  const eventOrder = new Map(event.map((sample, index) => [sample, index]));
  type Anchor = { native: Sample; event: Sample };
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

  function byTotals(source: Sample[]) {
    const byTotal = new Map<string, Sample | null>();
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
  const observationOrder = new Map(observations.map((sample, index) => [sample, index]));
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

type CounterSpan = {
  start: number;
  end: number;
  current: Sample;
  previous?: Sample;
  budget: RolloutUsage | null;
  warning?: string;
  recovered?: RolloutUsage;
};

function exactlyCovers(budget: RolloutUsage, requests: RolloutIncrement[]) {
  const observed = sumUsage(requests.map((request) => request.usage));
  return coreFields.every((key) => budget[key] !== null && budget[key] === observed[key]);
}

function sourceObserved(request: Request, source: ReturnType<typeof counterSource>) {
  if (source === "native") return true; // A confirmed thread counter covers either exporter.
  return source === "event" ? Boolean(request.event) : Boolean(request.native && !request.native.threadTotal);
}

function measuredInSpan(
  requests: Request[],
  measured: (RolloutIncrement | null)[],
  source: ReturnType<typeof counterSource>,
  start: number,
  end: number,
) {
  const candidates: RolloutIncrement[] = [];
  for (let position = start + 1; position <= end; position++) {
    const request = measured[position];
    if (request && sourceObserved(requests[position], source)) candidates.push(request);
  }
  return candidates;
}

function counterSpans(
  samples: Sample[],
  positions: Map<Sample, number>,
  requests: Request[],
  measured: (RolloutIncrement | null)[],
  note: Note,
) {
  const sources = { native: [] as CounterSpan[], event: [] as CounterSpan[], legacy: [] as CounterSpan[] };
  for (const current of samples) {
    const total = current.total;
    if (!total) continue;
    const source = counterSource(current);
    const spans = sources[source];
    const prior = spans.at(-1);
    const end = positions.get(current)!;
    const start = prior?.end ?? -1;
    if (end < start) {
      note("Conflicting cumulative usage order");
      continue;
    }
    if (prior) {
      const change = difference(total, prior.current.total!);
      const budget = change && coreFields.some((key) => change[key] !== null) ? change : null;
      const span: CounterSpan = { start, end, current, previous: prior.current, budget };
      if (!change) {
        const request = measured[end];
        if (request && comparable(total, request.usage)) span.recovered = withMissing(total, request.usage);
        else span.warning = "Cumulative token counter reset without recoverable baseline";
      } else if (!budget) span.warning = "Missing cumulative token baseline";
      spans.push(span);
    } else {
      const candidates = measuredInSpan(requests, measured, source, -1, end);
      // Only a proved origin can be compared to another source's first span.
      const budget = exactlyCovers(total, candidates) || (!candidates.length && current.fresh) ? total : null;
      spans.push({
        start,
        end,
        current,
        budget,
        warning: budget ? undefined : "Missing cumulative token baseline",
      });
    }
  }
  return sources;
}

function mixedIncrements(
  samples: Sample[],
  session_id: string,
  role: string,
  note: Note,
  onMirror?: (mirror: MirrorIdentity) => void,
) {
  const { requests, positions } = alignRequests(samples, note);
  const measured = requests.map(({ first, native, event }) => {
    const primary = native ?? event!;
    const last =
      primary.last && event?.last && sharedCountersAgree(primary.last, event.last)
        ? withMissing(primary.last, event.last)
        : (primary.last ?? event?.last);
    const identity = native && event ? sampleIdentity(first, native.responseId) : sampleIdentity(first);
    if (
      onMirror &&
      native &&
      event &&
      last &&
      native.ts &&
      event.ts &&
      first.ts &&
      identity &&
      (!native.last || !event.last || sharedCountersAgree(native.last, event.last))
    ) {
      const total = native.total ? withMissing(native.total, event.total) : event.total;
      const legacy = sampleIdentity({ ...native, total }, native.id ?? event.id);
      const session = redactAuditText(session_id);
      const current = usageIdentityKey(session, identity)!;
      const firstKey = usageIdentityKey(session, sampleIdentity(first));
      const legacyKey = usageIdentityKey(session, legacy);
      if (firstKey !== current || legacyKey !== current)
        onMirror({
          current,
          first: firstKey,
          legacy: legacyKey,
          firstTs: first.ts,
          nativeTs: native.ts,
          completeTs: native.ts > event.ts ? native.ts : event.ts,
        });
    }
    const model = primary.model ?? (primary.turn === event?.turn ? (event?.model ?? null) : null);
    return last
      ? { session_id, role, model, ts: primary.ts, identity, from_ts: primary.turnStart, usage: last }
      : null;
  });
  const { native, event, legacy } = counterSpans(samples, positions, requests, measured, note);
  const threadSpans = native.filter((span) => span.budget && span.end > span.start);
  const eventAugment = new Map<CounterSpan, RolloutUsage>();
  const warnings = native.filter((span) => !span.budget);
  function chooseFallback(fallback: CounterSpan[], preferred: CounterSpan[]) {
    const selected: CounterSpan[] = [];
    let index = 0;
    for (const span of fallback) {
      const { start, end, budget, current } = span;
      if (start >= end) continue;
      while (preferred[index] && preferred[index].end <= start) index++;
      const earlier = preferred[index];
      if (!earlier || earlier.start >= end) {
        if (budget) selected.push(span);
        else warnings.push(span);
        continue;
      }
      const source = counterSource(current);
      const candidates = measuredInSpan(requests, measured, source, start, end);
      const measuredCoverage =
        budget &&
        candidates.every(({ usage }) => coreFields.every((key) => usage[key] !== null)) &&
        exactlyCovers(budget, candidates);
      let coveredTo = start;
      for (let i = index; preferred[i] && preferred[i].start <= coveredTo; i++) {
        coveredTo = preferred[i].end;
        if (coveredTo >= end) break;
      }
      if (coveredTo < end && !measuredCoverage) {
        if (budget && positiveUsage(budget))
          warnings.push({
            ...span,
            warning: "Cumulative usage coverage overlaps without separable counters",
          });
        else if (!budget) warnings.push(span);
      }
      if (
        source === "event" &&
        earlier.current.threadTotal &&
        budget &&
        earlier.start === start &&
        earlier.end === end &&
        candidates.length &&
        coreFields.every((key) => budget[key] !== null && budget[key] === earlier.budget![key]) &&
        measuredCoverage
      )
        eventAugment.set(earlier, budget);
    }
    return selected;
  }
  const primary = [...threadSpans, ...chooseFallback(event, threadSpans)].sort((a, b) => a.start - b.start);
  const chosen = [...primary, ...chooseFallback(legacy, primary)];

  const increments: { position: number; increment: RolloutIncrement }[] = [];
  for (const interval of chosen) {
    const { start, end, current, previous, budget } = interval;
    const from_ts = previous?.ts ?? undefined;
    const candidates: RolloutIncrement[] = [];
    const candidatePositions: number[] = [];
    const source = counterSource(current);
    const covered =
      source === "event" && exactlyCovers(budget!, measuredInSpan(requests, measured, "native", start, end));
    for (let position = start + 1; position <= end; position++) {
      const request = measured[position];
      if (!request || (!covered && !sourceObserved(requests[position], source))) continue;
      measured[position] = null;
      const from =
        from_ts && request.ts && from_ts <= request.ts && (!request.from_ts || request.from_ts < from_ts)
          ? from_ts
          : request.from_ts;
      candidates.push({ ...request, from_ts: from });
      candidatePositions.push(position);
    }
    if (
      previous &&
      (current.model !== previous.model || current.modelEpoch !== previous.modelEpoch) &&
      !candidates.length
    )
      note("Cumulative usage spans a model change; attributed to the last observed model");
    const identity = sampleIdentity(current);
    const span = {
      session_id,
      role,
      model: current.model,
      ts: current.ts,
      identity: identity && "span:" + identity,
      from_ts,
      cumulative: true,
      usage: budget!,
    };
    const finalBudget = withMissing(budget!, eventAugment.get(interval) ?? null);
    const reconciled = reconcileSpan(finalBudget, candidates, span, note);
    for (const [index, increment] of reconciled.entries())
      increments.push({ position: increment.cumulative ? end : candidatePositions[index], increment });
  }
  for (const { end, warning, recovered } of warnings) {
    if (warning) note(warning);
    if (recovered && measured[end]) measured[end] = { ...measured[end], usage: recovered };
  }
  for (const [position, increment] of measured.entries())
    if (increment) increments.push({ position, increment });
  return increments.sort((a, b) => a.position - b.position).map((entry) => entry.increment);
}

function singleStreamIncrements(samples: Sample[], session_id: string, role: string, note: Note) {
  const increments: RolloutIncrement[] = [];
  function append(entries: RolloutIncrement[]) {
    for (const entry of entries) increments.push(entry);
  }
  let baseline: Sample | undefined;
  let pending: { request: RolloutIncrement; turn: string | null }[] = [];
  for (const sample of samples) {
    const common = { session_id, role, model: sample.model, ts: sample.ts };
    const identity = sampleIdentity(sample);
    const request = sample.last && { ...common, identity, from_ts: sample.turnStart, usage: sample.last };
    if (!sample.total) {
      if (request) pending.push({ request, turn: sample.turn });
      continue;
    }
    const earlier = pending.map((entry) => entry.request);
    const candidates = request ? [...earlier, request] : earlier;
    if (baseline?.total) {
      const budget = difference(sample.total, baseline.total);
      const sameModel = sample.model === baseline.model && sample.modelEpoch === baseline.modelEpoch;
      if (budget) {
        const from = baseline.ts ?? undefined;
        if (!sameModel && !candidates.length)
          note("Cumulative usage spans a model change; attributed to the last observed model");
        const span = {
          ...common,
          identity: identity && "span:" + identity,
          from_ts: from,
          cumulative: true,
          usage: budget,
        };
        // An unchanged cumulative snapshot can repeat the previous last record.
        if (positiveUsage(budget) || pending.length) {
          if (request && from && (!request.from_ts || request.from_ts < from)) request.from_ts = from;
          append(reconcileSpan(budget, candidates, span, note));
        } else if (!request) {
          increments.push(span);
        }
      } else if (request && comparable(sample.total, request.usage)) {
        append(earlier);
        increments.push({ ...request, usage: withMissing(sample.total, request.usage) });
      } else {
        append(candidates);
        note("Cumulative token counter reset without recoverable baseline");
      }
    } else {
      const observed = sumUsage(candidates.map((candidate) => candidate.usage));
      const exactlyCovered = coreFields.every(
        (key) => sample.total![key] !== null && sample.total![key] === observed[key],
      );
      if (exactlyCovered || (!candidates.length && sample.fresh)) {
        const span = {
          ...common,
          identity: identity && "span:" + identity,
          cumulative: true,
          usage: sample.total,
        };
        append(reconcileSpan(sample.total, candidates, span, note));
      } else {
        // An ambiguous last record can repeat an earlier request. Distinct
        // identities, turns, or measured counters can rule out that repeat.
        const identified = sample.id !== null || sample.ordinal !== null;
        const couldRepeat =
          request &&
          pending.some(
            ({ request: previous, turn }) =>
              !(identified && previous.identity && previous.identity !== request.identity) &&
              !(turn && sample.turn && turn !== sample.turn) &&
              sharedCountersAgree(previous.usage, request.usage),
          );
        append(couldRepeat ? earlier : candidates);
        note("Missing cumulative token baseline");
      }
    }
    baseline = sample;
    pending = [];
  }
  for (const { request } of pending) increments.push(request);
  return increments;
}
