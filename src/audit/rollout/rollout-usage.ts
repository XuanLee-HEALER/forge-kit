import { checkedUsage, isPlaceholder, positiveUsage } from "./rollout-counters";
import { mixedIncrements, singleStreamIncrements } from "./rollout-increments";
import { object, string, turnId, type RolloutRecord } from "./rollout-record";
import { mergeReplay } from "./rollout-requests";
import type { MirrorIdentity, Note, Sample } from "./rollout-usage-types";
import { sumUsage } from "../cost/usage";

/** Decode request observations in capture order and aggregate reconstructed increments for one session. */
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
    const usage = native ? payload.usage : undefined;
    const lastRaw = native
      ? (payload.last_token_usage ?? info.last_token_usage)
      : (info.last_token_usage ?? payload.last_token_usage);
    const placeholder = usage == null && isPlaceholder(lastRaw);
    const last = placeholder ? null : checkedUsage(usage ?? lastRaw, note);
    if (!total && !last && !placeholder) continue;
    const sampleTurn = turn ?? latestTurn;
    const model =
      string(payload.model) ?? (sampleTurn ? contexts.get(sampleTurn)?.model : null) ?? lastObservedModel;
    if ((total || last) && string(payload.model)) {
      if (model !== lastObservedModel) modelEpoch++;
      context = { ...context, model };
      lastObservedModel = model;
      if (sampleTurn) contexts.set(sampleTurn, { model, effort: contexts.get(sampleTurn)?.effort ?? null });
    }
    const effort = string(payload.effort);
    if (total || last) {
      if (model) models.add(model);
      if (effort) efforts.add(effort);
    }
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
      placeholder,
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
    const identity = total || last ? id : null;
    const first = identity ? source.get(identity) : undefined;
    if (first) mergeReplay(first, sample, note);
    else {
      samples.push(sample);
      if (identity) source.set(identity, sample);
    }
  }

  const measured = samples.find((sample) => sample.total || sample.last);
  const mixed =
    measured && samples.some((sample) => sample.native !== measured.native && (sample.total || sample.last));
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
