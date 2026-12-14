import { readSync } from "node:fs";
import type { RolloutObject } from "../../audit/rollout/rollout-record";
import { readBlock, SessionFileChanged, type SessionLine } from "./session-file";

type Frame = {
  shape: "object" | "array";
  phase: "first" | "key" | "colon" | "value" | "after";
  target: RolloutObject | null;
  key: string | null;
};

const metadata = new Set(["type", "timestamp", "ts", "ordinal", "role"]);
const primitive = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[Ee][+-]?[0-9]+)?)$/;
const limit = 256;

/** Match the encrypted type family counted by session statistics. */
export function encryptedTranscriptType(value: unknown): boolean {
  return typeof value === "string" && /^encrypted(?:_|$)/i.test(value);
}

/**
 * Recover only bounded metadata from a large line. Validate the whole structure so
 * a timestamp or type before a large payload cannot be overridden later on the line.
 */
export function oversizedMetadata(fd: number, row: SessionLine): RolloutObject | undefined {
  const result: RolloutObject = {};
  const payload: RolloutObject = {};
  const stack: Frame[] = [];
  let before = true;
  let valid = true;
  let encrypted = false;
  let token: "string" | "primitive" | null = null;
  let parts = "";
  let tokenLength = 0;
  let escaped = false;
  let unicode = 0;

  function begin(shape: Frame["shape"], target: Frame["target"]) {
    if (stack.length >= 64) {
      valid = false;
      return;
    }
    stack.push({ shape, target, key: null, phase: "first" });
  }

  function value(frame: Frame, character: string) {
    if (frame.phase !== "value" && !(frame.shape === "array" && frame.phase === "first")) {
      valid = false;
      return;
    }
    frame.phase = "after";
    if (character === "{") {
      begin("object", frame.target === result && frame.key === "payload" ? payload : null);
      return;
    }
    if (character === "[") {
      begin("array", null);
      return;
    }
    if (character !== '"' && !/[tfn0-9-]/.test(character)) {
      valid = false;
      return;
    }
    token = character === '"' ? "string" : "primitive";
    parts = character;
    tokenLength = 1;
  }

  function save(parsed: unknown) {
    const frame = stack.at(-1)!;
    if (frame.phase === "first" || frame.phase === "key") {
      frame.key = typeof parsed === "string" ? parsed : null;
      if (frame.key?.replaceAll("-", "_").toLowerCase() === "encrypted_content") encrypted = true;
      if (
        frame.target &&
        frame.key !== null &&
        (metadata.has(frame.key) || (frame.target === result && frame.key === "payload"))
      ) {
        if (Object.hasOwn(frame.target, frame.key)) valid = false;
        else frame.target[frame.key] = undefined;
      }
      frame.phase = "colon";
      return;
    }
    if (frame.key === "type" && encryptedTranscriptType(parsed)) encrypted = true;
    if (frame.target && frame.key !== null && metadata.has(frame.key)) frame.target[frame.key] = parsed;
  }

  function finishToken() {
    const kind = token;
    token = null;
    if (kind === "string" && tokenLength > limit) {
      save(undefined);
    } else if (kind === "primitive" && (tokenLength > limit || !primitive.test(parts))) {
      valid = false;
    } else {
      save(JSON.parse(parts));
    }
  }

  function characterAt(character: string) {
    if (token === "primitive" && /[\s,}\]]/.test(character)) finishToken();
    if (token !== null) {
      if (++tokenLength <= limit) parts += character;
      if (token === "primitive") return;
      if (unicode) {
        if (!/[a-fA-F0-9]/.test(character)) valid = false;
        unicode--;
      } else if (escaped) {
        escaped = false;
        if (character === "u") unicode = 4;
        else if (!'"\\/bfnrt'.includes(character)) valid = false;
      } else if (character === "\\") escaped = true;
      else if (character === '"') finishToken();
      else if (character.charCodeAt(0) < 32) valid = false;
      return;
    }
    if (/^[ \t\r\n]$/.test(character)) return;
    if (before) {
      before = false;
      if (character !== "{") valid = false;
      else begin("object", result);
      return;
    }
    const frame = stack.at(-1);
    if (!frame) {
      valid = false;
      return;
    }
    if (character === (frame.shape === "object" ? "}" : "]")) {
      if (frame.phase === "first" || frame.phase === "after") stack.pop();
      else valid = false;
    } else if (frame.phase === "after") {
      if (character !== ",") valid = false;
      else frame.phase = frame.shape === "object" ? "key" : "value";
    } else if (frame.phase === "colon") {
      if (character !== ":") valid = false;
      else frame.phase = "value";
    } else if (frame.shape === "object" && (frame.phase === "first" || frame.phase === "key")) {
      if (character !== '"') valid = false;
      else {
        token = "string";
        parts = '"';
        tokenLength = 1;
      }
    } else {
      value(frame, character);
    }
  }

  const buffer = Buffer.allocUnsafe(readBlock);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let offset = row.start;
    while (valid && offset < row.end) {
      const length = readSync(fd, buffer, 0, Math.min(buffer.length, row.end - offset), offset);
      if (!length) throw new SessionFileChanged();
      offset += length;
      const chunk = decoder.decode(buffer.subarray(0, length), { stream: offset < row.end });
      for (const character of chunk) {
        characterAt(character);
        if (!valid) break;
      }
    }
  } catch (error) {
    if (error instanceof SessionFileChanged) throw error;
    return undefined;
  }
  if (!valid || before || stack.length || token !== null) return undefined;
  if (encrypted) payload.encrypted_content = true;
  result.payload = payload;
  return result;
}
