import { redactAuditOutputLabels, redactAuditText } from "../../shared/redact";
import { redactAuditRuntimeCommand } from "./runtime-query";
import { object, string } from "../../rollout/rollout-record";

const statusPattern = /^(?:ok|success|failed|completed|timeout|error|pass)$/i;
const textTypes = new Set(["text", "input_text", "output_text"]);

export function stripTerminal(text: string) {
  return text
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c|$)/g, "")
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]*[@-Z\\-~]/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "");
}

export function removeOutputBodies(text: string) {
  return text.replace(
    /<(environment_context|system-reminder|developer_instructions|INSTRUCTIONS|user_shell_command|developer|system|file_?contents?|file_body)(?=\s|>)[^>]*(?:>[\s\S]*?(?:<\/\1\s*>|$)|$)/gi,
    "\n",
  );
}

export function safeOutputText(text: string) {
  return redactAuditOutputLabels(redactAuditText(redactAuditRuntimeCommand(text)))
    .replace(/(["'])(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)[^"'\n]*\1/gi, "$1[redacted path]$1")
    .replace(/\bfile:\/\/\/[^\s"'<>()[\]{},;:]+/gi, "[redacted path]")
    .replace(/(?<![\w/:])(?:\/[\p{L}\p{N}_.~%-]+)+[^\s"'<>()[\]{},;:]*/gu, "[redacted path]")
    .replace(/(?<![\w/])(?:~[\\/]|[A-Za-z]:[\\/]|\\\\)[^\s"'<>()[\]{},;]+/g, "[redacted path]")
    .replace(
      /(?<![\w/-])(?:\.\/)?\.(?:codex|workbench|ssh|aws|gnupg|config|env)(?:[\\/][^\s"'<>()[\]{},;:]*)?/g,
      "[redacted path]",
    );
}

type OutputChannel = "text" | "stderr";
export type OutputParts = Record<OutputChannel, string[]> & {
  metadata: Set<string>;
  omitted: boolean;
  structured: boolean;
};

function exitCode(value: unknown, parts: OutputParts) {
  if (typeof value === "number" && Number.isSafeInteger(value)) parts.metadata.add("Exit code " + value);
}

const closingHeader = /^(?:Final output|Output|Original output):$/i;
const execHeader =
  /^(?:Chunk ID:|Wall time(?:[: ]|$)|Process (?:exited with |running with session ID )|Exit code:|Script (?:completed|running with cell ID)\b|Warning: truncated output\b|Total (?:output )?lines: \d+\s*$)/i;

function readExecEnvelope(lines: string[], parts: OutputParts) {
  let start = 0;
  for (; start < lines.length; start++) {
    const line = lines[start].trim();
    if (closingHeader.test(line)) return lines.slice(start + 1).join("\n");
    if (!line || /^Original token count: \d+$/i.test(line)) continue;
    if (!execHeader.test(line)) break;
    const exit = /^(?:Process exited with (?:code|status)|Exit code:)\s*(-?\d+)$/i.exec(line);
    if (exit) exitCode(Number(exit[1]), parts);
    else if (/^Script completed\b/i.test(line)) parts.metadata.add("completed");
    else if (/^Warning: truncated output\b/i.test(line)) parts.omitted = true;
  }
  return lines.slice(start).join("\n");
}

export function addResult(
  value: unknown,
  parts: OutputParts,
  explicit: boolean,
  depth = 0,
  channel: OutputChannel = "text",
) {
  if (value === null || value === undefined) return;
  if (depth >= 5) {
    parts.omitted = true;
    return;
  }
  const add = (child: unknown, target = channel) => addResult(child, parts, explicit, depth + 1, target);
  if (typeof value === "string") {
    const text = stripTerminal(value).trim();
    if (!text) return;
    // Some CLI tools return JSON encoded as one text block.
    if (/^[\[{]/.test(text)) {
      try {
        const decoded: unknown = JSON.parse(text);
        if (
          explicit &&
          (execResult(object(decoded)) ||
            (Array.isArray(decoded) &&
              decoded.length &&
              decoded.every((entry) => promiseResult(object(entry)))))
        )
          add(decoded);
        else parts.structured = true;
        return;
      } catch {
        /* Ordinary text can start with a bracket. */
      }
    }
    if (explicit && execHeader.test(text.split("\n", 1)[0])) {
      add(readExecEnvelope(text.split("\n"), parts));
      return;
    }
    parts[channel].push(text);
    return;
  }
  if (Array.isArray(value)) {
    for (const block of value) {
      const data = object(block);
      if (textTypes.has(string(data.type) ?? "") && typeof data.text === "string") add(data.text);
      else if (explicit && promiseResult(data)) add(data.value);
      else parts.structured = true;
    }
    if (!value.length) parts.structured = true;
    return;
  }
  const data = object(value);
  if (explicit && promiseResult(data)) {
    add(data.value);
    return;
  }
  exitCode(data.exit_code ?? data.exitCode, parts);
  if (typeof data.status === "string" && statusPattern.test(data.status)) parts.metadata.add(data.status);
  if (data.isError === true) parts.metadata.add("error");
  if (data.type !== undefined) {
    if (textTypes.has(string(data.type) ?? "") && typeof data.text === "string") add(data.text);
    else parts.structured = true;
    return;
  }
  if (typeof data.stdout === "string" || typeof data.stderr === "string") {
    if (typeof data.stdout === "string") add(data.stdout);
    if (typeof data.stderr === "string") add(data.stderr, "stderr");
  } else if (Array.isArray(data.content)) add(data.content);
  else if (explicit && (execResult(data) || execResult(object(data.output)))) {
    if (typeof data.output === "string" || Array.isArray(data.output)) add(data.output);
    else add(data.result ?? data.output);
  } else if (explicit && typeof data.output === "string" && Object.keys(data).length === 1) add(data.output);
  else parts.structured = true;
}

function execResult(data: Record<string, unknown>, depth = 0): boolean {
  if (depth >= 5) return false;
  return (
    Object.hasOwn(data, "stdout") ||
    Object.hasOwn(data, "stderr") ||
    (Object.hasOwn(data, "output") &&
      ["exit_code", "exitCode", "wall_time_seconds", "status", "session_id", "chunk_id"].some((key) =>
        Object.hasOwn(data, key),
      )) ||
    (Object.hasOwn(data, "result") &&
      Object.keys(data).length === 1 &&
      execResult(object(data.result), depth + 1)) ||
    promiseResult(data, depth)
  );
}

function promiseResult(data: Record<string, unknown>, depth = 0) {
  return (
    data.status === "fulfilled" && Object.keys(data).length === 2 && execResult(object(data.value), depth + 1)
  );
}
