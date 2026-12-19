import { redactAuditText } from "../../shared/redact";
import {
  comparable,
  coreFields,
  difference,
  positiveUsage,
  reconcileSpan,
  sharedCountersAgree,
  withMissing,
} from "./rollout-counters";
import {
  alignRequests,
  counterSource,
  sampleIdentity,
  usageIdentityKey,
  type Request,
} from "./rollout-requests";
import type { MirrorIdentity, Note, RolloutIncrement, RolloutUsage, Sample } from "./rollout-usage-types";

type CounterSpan = {
  start: number;
  end: number;
  current: Sample;
  previous?: Sample;
  budget: RolloutUsage | null;
  warning?: string;
  recovered?: RolloutUsage;
};

/** Verify that a selected budget proves usage at a placeholder's observation. */
function coversPlaceholder(sample: Sample, budget: RolloutUsage, current: Sample, previous?: Sample) {
  if (coreFields.some((field) => budget[field] === null)) return false;
  if (!previous) return sample === current;
  const source = counterSource(current);
  if (
    counterSource(previous) !== source ||
    (sample.total ? sample !== current : source !== "native" && sample.native !== current.native)
  )
    return false;
  return (
    (!previous.ts || !current.ts || previous.ts <= current.ts) &&
    (!sample.ts || ((!previous.ts || previous.ts <= sample.ts) && (!current.ts || sample.ts <= current.ts)))
  );
}

/** Require each core counter to match the observed requests. Entirely missing counters stay unknown. */
function exactlyCovers(budget: RolloutUsage, requests: RolloutIncrement[]) {
  return coreFields.every((key) => {
    if (budget[key] === null) return false;
    let observed: number | null = null;
    for (const { usage } of requests) {
      const value = usage[key];
      if (value !== null) observed = (observed ?? 0) + value;
    }
    return budget[key] === observed;
  });
}

/** Check whether a request belongs to this counter source or to a confirmed thread-wide span. */
function sourceObserved(request: Request, source: ReturnType<typeof counterSource>) {
  if (source === "native") return true; // A confirmed thread counter covers either exporter.
  return source === "event" ? Boolean(request.event) : Boolean(request.native && !request.native.threadTotal);
}

/** Select available per-request measurements between the exclusive start and inclusive end positions. */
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

/** Build candidate cumulative spans for each counter source, preserving resets and unresolved baselines. */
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

/** Reconcile overlapping counter streams and per-request observations without counting a mirrored request twice. */
export function mixedIncrements(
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
  const threadSpans: CounterSpan[] = [];
  const warnings: CounterSpan[] = [];
  for (const span of native) {
    if (!span.budget) warnings.push(span);
    else if (span.end > span.start) threadSpans.push(span);
  }
  const eventAugment = new Map<CounterSpan, RolloutUsage>();
  /** Keep fallback spans outside preferred coverage and supplement compatible thread budgets where proved. */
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

  const placeholders = new Map<number, Sample[]>();
  const uncovered = new Set<Sample>();
  for (const sample of samples) {
    if (!sample.placeholder) continue;
    const position = positions.get(sample)!;
    const atPosition = placeholders.get(position);
    if (atPosition) atPosition.push(sample);
    else placeholders.set(position, [sample]);
    uncovered.add(sample);
  }
  const selectedAt = new Map<number, CounterSpan>();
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
      if (placeholders.has(position)) selectedAt.set(position, interval);
      for (const sample of placeholders.get(position) ?? []) {
        if (coversPlaceholder(sample, budget!, current, previous)) uncovered.delete(sample);
      }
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
  // A zero-delta repeat or an equivalent mirror proves coverage without adding another increment.
  if (uncovered.size) {
    for (const spans of [native, event, legacy]) {
      for (const { start, end, current, previous, budget } of spans) {
        if (!budget || !uncovered.has(current)) continue;
        const selected = selectedAt.get(end);
        // An anonymous repeat shares the prior request's position. A native mirror may
        // own that position, but its matching cumulative reading proves the same zero delta.
        const repeat =
          start === end &&
          !positiveUsage(budget) &&
          (!selected ||
            counterSource(selected.current) === counterSource(current) ||
            (selected.end === end && comparable(previous?.total ?? null, selected.current.total)));
        const mirror =
          selected?.start === start && selected.end === end && comparable(budget, selected.budget);
        if ((repeat || mirror) && coversPlaceholder(current, budget, current, previous))
          uncovered.delete(current);
      }
    }
    if (uncovered.size) note("Inconsistent token counters");
  }
  for (const { end, warning, recovered } of warnings) {
    if (warning) note(warning);
    if (recovered && measured[end]) measured[end] = { ...measured[end], usage: recovered };
  }
  for (const [position, increment] of measured.entries())
    if (increment) increments.push({ position, increment });
  return increments.sort((a, b) => a.position - b.position).map((entry) => entry.increment);
}

/** Rebuild increments from adjacent cumulative samples and pending requests in a single stream. */
export function singleStreamIncrements(samples: Sample[], session_id: string, role: string, note: Note) {
  const increments: RolloutIncrement[] = [];
  function append(entries: RolloutIncrement[]) {
    for (const entry of entries) increments.push(entry);
  }
  let baseline: Sample | undefined;
  let placeholders: Sample[] = [];
  let pending: { request: RolloutIncrement; turn: string | null }[] = [];
  for (const sample of samples) {
    if (sample.placeholder) placeholders.push(sample);
    const common = { session_id, role, model: sample.model, ts: sample.ts };
    const identity = sampleIdentity(sample);
    const request = sample.last && { ...common, identity, from_ts: sample.turnStart, usage: sample.last };
    if (!sample.total) {
      if (request) pending.push({ request, turn: sample.turn });
      continue;
    }
    const earlier = pending.map((entry) => entry.request);
    const candidates = request ? [...earlier, request] : earlier;
    const firstBudget =
      !baseline && (exactlyCovers(sample.total, candidates) || (!candidates.length && sample.fresh));
    const budget = baseline?.total
      ? difference(sample.total, baseline.total)
      : firstBudget
        ? sample.total
        : null;
    for (const placeholder of placeholders)
      if (!budget || !coversPlaceholder(placeholder, budget, sample, baseline))
        note("Inconsistent token counters");
    placeholders = [];
    if (baseline?.total) {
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
      if (firstBudget) {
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
  if (placeholders.length) note("Inconsistent token counters");
  for (const { request } of pending) increments.push(request);
  return increments;
}
