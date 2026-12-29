import { rexAskDisabled } from "./ask-switch";
import { notifyRex } from "./notify";
import { parseRexObject, rexActionArgs, runRex } from "./process";
import { rexStatus } from "./status";

type Option = { id: string; label: string; description?: string };
type Question = {
  id: string;
  question: string;
  header?: string;
  options?: Option[];
  multiple: boolean;
  allow_other: boolean;
  placeholder?: string;
  value?: string;
};
type Answer =
  | { kind: "option"; option_id: string; label: string }
  | { kind: "options"; option_ids: string[]; labels: string[] }
  | { kind: "other" | "text"; text: string };
type Status = "answered" | "cancelled" | "timeout" | "no_client" | "unsupported" | "busy" | "failed";

export type AskOptions = {
  json?: boolean;
  questions?: string;
  title?: string;
  options?: string;
  multiple?: boolean;
  allowOther?: boolean;
  placeholder?: string;
  value?: string;
  timeout?: string;
};

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON object");
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string, required = false): string | undefined {
  if (value === undefined && !required) return undefined;
  if (typeof value !== "string" || (required && !value.trim())) throw new Error(`Invalid ${field}`);
  return value;
}

function flag(value: unknown, field: string) {
  if (value === undefined) return false;
  if (typeof value !== "boolean") throw new Error(`Invalid ${field}`);
  return value;
}

function unique(ids: string[], field: string) {
  if (new Set(ids).size !== ids.length) throw new Error(`Duplicate ${field}`);
}

function normalize(value: unknown): Question {
  const raw = object(value);
  const id = text(raw.id, "question id", true)!;
  const question = text(raw.question, "question", true)!;
  const header = text(raw.header, "header");
  const multiple = flag(raw.multiple, "multiple");
  const allow_other = flag(raw.allow_other, "allow_other");
  const placeholder = text(raw.placeholder, "placeholder");
  const initial = text(raw.value, "value");
  if (multiple && allow_other) throw new Error("multiple and allow_other are mutually exclusive");
  let options: Option[] | undefined;
  if (raw.options !== undefined) {
    if (!Array.isArray(raw.options) || !raw.options.length)
      throw new Error("Expected a nonempty options array");
    options = raw.options.map((item, index) => {
      const option = object(item);
      return {
        id: text(option.id ?? String(index + 1), "option id", true)!,
        label: text(option.label, "option label", true)!,
        description: text(option.description, "description"),
      };
    });
    unique(
      options.map(({ id }) => id),
      "option id",
    );
    if (placeholder !== undefined || initial !== undefined)
      throw new Error("placeholder and value require text input");
  } else if (multiple || allow_other) throw new Error("multiple and allow_other require options");
  return { id, question, header, options, multiple, allow_other, placeholder, value: initial };
}

function questions(args: AskOptions): Question[] {
  if (args.questions !== undefined) {
    if (
      args.title !== undefined ||
      args.options !== undefined ||
      args.multiple ||
      args.allowOther ||
      args.placeholder !== undefined ||
      args.value !== undefined
    )
      throw new Error("--questions cannot be combined with single-question options");
    const parsed: unknown = JSON.parse(args.questions);
    const list = Array.isArray(parsed) ? parsed : object(parsed).questions;
    if (!Array.isArray(list) || !list.length) throw new Error("Expected a nonempty questions array");
    const result = list.map(normalize);
    unique(
      result.map(({ id }) => id),
      "question id",
    );
    return result;
  }
  return [
    normalize({
      id: "question",
      question: args.title,
      options: args.options === undefined ? undefined : JSON.parse(args.options),
      multiple: args.multiple,
      allow_other: args.allowOther,
      placeholder: args.placeholder,
      value: args.value,
    }),
  ];
}

function answerFor(question: Question, value: unknown): Answer {
  const raw = object(value);
  if (!question.options && raw.kind === "text" && typeof raw.text === "string")
    return { kind: "text", text: raw.text };
  if (question.allow_other && raw.kind === "other" && typeof raw.text === "string")
    return { kind: "other", text: raw.text };
  if (question.options && !question.multiple && raw.kind === "option") {
    const option = question.options.find(({ id }) => id === raw.option_id);
    if (option) return { kind: "option", option_id: option.id, label: option.label };
  }
  if (question.options && question.multiple && raw.kind === "options") {
    // Rex encodes an empty Lua table as an object. Both empty return fields
    // distinguish an explicit empty selection from an invalid result.
    const ids = Array.isArray(raw.option_ids)
      ? raw.option_ids
      : Object.keys(object(raw.option_ids)).length === 0 && Object.keys(object(raw.labels)).length === 0
        ? []
        : null;
    if (!ids) throw new Error("Invalid Rex selection");
    const selected = ids.map((id) => question.options?.find((option) => option.id === id));
    if (selected.every((option): option is Option => option !== undefined)) {
      const option_ids = selected.map(({ id }) => id);
      unique(option_ids, "selected option id");
      return { kind: "options", option_ids, labels: selected.map(({ label }) => label) };
    }
  }
  throw new Error("Invalid Rex answer");
}

function failureStatus(reason: string): Status {
  return reason === "cli_failed" || reason === "failed"
    ? "failed"
    : reason === "unsupported" || reason === "not_installed" || reason === "not_loaded"
      ? "unsupported"
      : "no_client";
}

/** Ask a sequence of validated questions and keep only positively identified answers. */
export function runAsk(args: AskOptions) {
  const list = questions(args);
  const timeout = Number(args.timeout ?? 120);
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 3600)
    throw new Error("Expected a finite positive timeout of at most 3600 seconds");
  const disabled = rexAskDisabled();
  const answers: Record<string, Answer> = Object.create(null);
  let interrupted_question_id: string | null = list[0].id;
  let status: Status = "failed";
  let detail: string | null = null;
  let waiting = false;
  try {
    const ready = disabled ? null : rexStatus();
    if (!ready) {
      status = failureStatus("disabled");
      detail = "disabled";
    } else if (!ready.ask_attemptable) {
      status = failureStatus(ready.reason);
      detail = ready.detail ?? ready.reason;
    } else {
      notifyRex("blocked", "question");
      waiting = true;
      for (const question of list) {
        interrupted_question_id = question.id;
        const action = question.options ? "forge_ask_pick" : "forge_ask_input";
        // Give the request time for the Action's bounded context checks as well as the prompt.
        const requestTimeout = Math.ceil(timeout * 1000) + 60_000;
        const result = runRex(
          [
            ...rexActionArgs(action, { question, timeout, cwd: process.cwd() }),
            "--timeout",
            `${requestTimeout}ms`,
          ],
          requestTimeout + 1000,
        );
        const parsed = parseRexObject(result);
        if (result.status === "timeout") {
          status = "timeout";
          break;
        }
        if (result.status === "no_cli") {
          status = "no_client";
          break;
        }
        if (parsed?.status === "answered") {
          answers[question.id] = answerFor(question, parsed.answer);
          interrupted_question_id = null;
          status = "answered";
          continue;
        }
        status = "failed";
        switch (parsed?.status) {
          case "cancelled":
          case "timeout":
          case "no_client":
          case "unsupported":
          case "busy":
          case "failed":
            status = parsed.status;
            if (typeof parsed.detail === "string") detail = parsed.detail;
            break;
        }
        break;
      }
    }
  } catch {
    status = "failed";
    detail = "Invalid or unavailable Rex response";
  } finally {
    if (waiting) notifyRex("clear");
  }
  const result = { status, answers, interrupted_question_id, detail };
  // Keep the structured result identical in both modes; diagnostics stay separate.
  console.log(JSON.stringify(result, null, args.json ? undefined : 2));
  if (status !== "answered") {
    console.error(
      disabled
        ? "Rex questions are disabled. Ask the operator in chat or use the native question tool."
        : "Rex question was not completed. Retry when available or ask the operator in chat.",
    );
    process.exitCode = 1;
  }
}
