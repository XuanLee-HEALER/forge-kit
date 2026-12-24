import type { RuntimePrimitive } from "../workbench/runtime-config";

export type RuntimeCommand = RuntimePrimitive | "list";

export interface RuntimeCliOptions {
  json?: boolean;
  env?: string;
  service?: string;
  repo?: string;
  fromSha?: string;
  toRef?: string;
  limit?: string;
  live?: boolean;
  withAdapter?: boolean;
  from?: string;
  to?: string;
  minutes?: string;
  level?: string;
  trace?: string;
  grep?: string;
  param?: string[];
  target?: string;
  expr?: string;
  metric?: string;
}

export class RuntimeParameterError extends Error {}

export interface RuntimeInputs {
  env?: string;
  service?: string;
  target?: string;
  from_unix?: number;
  to_unix?: number;
  from_iso?: string;
  to_iso?: string;
  limit?: number;
  level?: string;
  trace?: string;
  grep?: string;
  metric?: string;
  expr?: string;
  params_json?: string;
}

type Instant = { second: number; fraction: string };
const maxSecond = 8_640_000_000_000;
const isoTime =
  /^(\d{4}|[+-]\d{6})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})$/;

function validInstant({ second, fraction }: Instant): boolean {
  return Number.isSafeInteger(second) && Math.abs(second) <= maxSecond && (second < maxSecond || !fraction);
}

function instant(input: string, option: string): Instant {
  const invalid = () =>
    new RuntimeParameterError(`${option} must be Unix seconds or a valid ISO timestamp with a timezone.`);
  if (input !== input.trim()) throw invalid();
  if (/^-?\d+$/.test(input)) {
    const value = { second: Number(input), fraction: "" };
    if (validInstant(value)) return value;
    throw invalid();
  }

  const parts = isoTime.exec(input);
  if (!parts) throw invalid();
  const [, year, month, day, hour, minute, second = "00", fraction = "", timezone] = parts;
  const [y, m, d, h, min, s] = [year, month, day, hour, minute, second].map(Number);
  if (year === "-000000" || m < 1 || m > 12 || h > 23 || min > 59 || s > 59) throw invalid();
  const leap = y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (d < 1 || d > monthDays[m - 1]) throw invalid();

  let offset = 0;
  if (timezone !== "Z") {
    const hours = Number(timezone.slice(1, 3));
    const minutes = Number(timezone.slice(-2));
    if (hours > 23 || minutes > 59) throw invalid();
    offset = (hours * 60 + minutes) * (timezone.startsWith("-") ? -1 : 1);
  }

  // Shift the calendar date first, so offset conversion at the Date limits still works.
  const utc = new Date(0);
  const dayOffset = Math.floor((h * 60 + min - offset) / 1440);
  const minuteOfDay = h * 60 + min - offset - dayOffset * 1440;
  utc.setUTCFullYear(y, m - 1, d + dayOffset);
  utc.setUTCHours(0, minuteOfDay, s, 0);
  const value = { second: utc.getTime() / 1000, fraction: fraction.replace(/0+$/, "") };
  if (!validInstant(value)) throw invalid();
  return value;
}

function timeWindow(
  fromArg: string | undefined,
  toArg: string | undefined,
  minutesArg: string | undefined,
  now: number,
) {
  if (fromArg !== undefined && toArg !== undefined && minutesArg !== undefined)
    throw new RuntimeParameterError("--minutes conflicts with explicit --from and --to.");
  const minutes = minutesArg === undefined ? 15 : positiveInteger(minutesArg, "minutes", 1440);
  const currentSecond = Math.floor(now / 1000);
  const current = {
    second: currentSecond,
    fraction: String(now - currentSecond * 1000)
      .padStart(3, "0")
      .replace(/0+$/, ""),
  };
  const from = fromArg === undefined ? undefined : instant(fromArg, "--from");
  const to = toArg === undefined ? undefined : instant(toArg, "--to");
  const end =
    to ?? (from && minutesArg !== undefined ? { ...from, second: from.second + minutes * 60 } : current);
  const start = from ?? { ...end, second: end.second - minutes * 60 };
  if (!validInstant(start) || !validInstant(end))
    throw new RuntimeParameterError("The calculated time window is outside the supported date range.");
  if (start.second > end.second || (start.second === end.second && start.fraction > end.fraction))
    throw new RuntimeParameterError("--from must be earlier than or equal to --to.");
  return {
    from_unix: start.second,
    to_unix: end.second,
    from_iso: new Date(start.second * 1000).toISOString(),
    to_iso: new Date(end.second * 1000).toISOString(),
  };
}

function positiveInteger(raw: string, name: string, max: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || raw !== raw.trim() || value < 1 || value > max)
    throw new RuntimeParameterError(`--${name} must be an integer from 1 to ${max}.`);
  return value;
}

export function resolveRuntimeOptions(command: RuntimeCommand, values: RuntimeCliOptions, now: number) {
  const params = new Map<string, string>();
  for (const value of values.param ?? []) {
    const equal = value.indexOf("=");
    if (equal <= 0) throw new RuntimeParameterError("--param requires a nonempty key in k=v form.");
    params.set(value.slice(0, equal), value.slice(equal + 1));
  }

  const { env, live = false, withAdapter = false } = values;
  if (live && !env?.trim()) throw new RuntimeParameterError("--live requires --env.");
  const limit = positiveInteger(values.limit ?? "100", "limit", 500);
  const inputs: RuntimeInputs = {
    env,
    service: values.service,
    target: values.target,
    ...(command === "logs" || command === "metrics"
      ? timeWindow(values.from, values.to, values.minutes, now)
      : {}),
    limit: command === "logs" || command === "query" || command === "changes" ? limit : undefined,
    level: values.level,
    trace: values.trace,
    grep: values.grep,
    metric: values.metric,
    expr: values.expr,
    params_json:
      command === "query" || (command === "logs" && params.size > 0)
        ? JSON.stringify(Object.fromEntries(params))
        : undefined,
  };
  return {
    inputs,
    params,
    limit,
    live,
    withAdapter,
    repo: values.repo,
    fromSha: values.fromSha,
    toRef: values.toRef,
  };
}
