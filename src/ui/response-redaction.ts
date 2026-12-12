import {
  redactAuditOutputLabels,
  redactAuditText,
  sensitiveKey,
  sensitiveRuntimeKey,
} from "../shared/redact";

const quoted = String.raw`"(?:\\[\s\S]|[^"\\])*"|\x27(?:\\[\s\S]|[^\x27\\])*\x27`;
const unfinishedQuote = String.raw`"(?:\\[\s\S]|[^"\\])*\\?$|\x27(?:\\[\s\S]|[^\x27\\])*\\?$`;
const compound = String.raw`[{}\[\]]`;
const plainLabel = String.raw`(?<![\w.-])([\w.-]+)([ \t]*:[ \t]*|[ \t]+=[ \t]*|=[ \t]*)`;
const boundaries = String.raw`${plainLabel}|\{(?=\s*")|\[(?=\s*(?:["{\[-]|\d|true|false|null))|(?:${quoted})(?=\s*:)|^[ \t]*(?=(?:${quoted})[ \t]*$)`;
const separator = /\s*:\s*/y;
const scalar = new RegExp(String.raw`(?:${quoted}|${unfinishedQuote}|[^\s,}\]]+)`, "y");
const assignment = new RegExp(String.raw`(?:${quoted}|\\[\s\S]|[^\s\x27"\\])*(?:${unfinishedQuote})?`, "y");
const lineTail = /[^\r\n]+/y;
const cookieHeader = /[^\r\n]*(?:\r\n[ \t]+[^\r\n]*)*/y;

function plainText(text: string): string {
  return redactAuditOutputLabels(redactAuditText(text));
}

function decodedString(token: string): string {
  if (!token.startsWith('"')) return token.slice(1, -1);
  try {
    return JSON.parse(token) as string;
  } catch {
    return token.slice(1, -1);
  }
}

/** Find a compound value's end while ignoring braces within quoted strings. */
function compoundEnd(text: string, start: number): number {
  const tokens = new RegExp(String.raw`${quoted}|${unfinishedQuote}|${compound}`, "g");
  tokens.lastIndex = start + 1;
  let depth = 1;
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    if (match[0] === "{" || match[0] === "[") depth++;
    if ((match[0] === "}" || match[0] === "]") && --depth === 0) return tokens.lastIndex;
  }
  return text.length;
}

/** Redact quoted fields in JSON, JSONL and embedded records without reformatting other values. */
function redactRecord(text: string, start: number, standalone: boolean): { end: number; text: string } {
  const limit = standalone ? text.length : compoundEnd(text, start);
  const record = text.slice(start, limit);
  const tokens = new RegExp(quoted, "g");
  let cursor = 0;
  let result = "";
  for (let match = tokens.exec(record); match; match = tokens.exec(record)) {
    const original = match[0];
    const content = decodedString(original);
    separator.lastIndex = tokens.lastIndex;
    const label = separator.exec(record);
    if (label && sensitiveRuntimeKey(content)) {
      const value = separator.lastIndex;
      scalar.lastIndex = value;
      const first = record[value];
      tokens.lastIndex = first === "{" || first === "[" ? compoundEnd(record, value) : value;
      if (tokens.lastIndex === value) {
        const token = scalar.exec(record)?.[0];
        tokens.lastIndex = token ? value + token.length : value;
      }
      const secret = record.slice(value, tokens.lastIndex);
      result += plainText(record.slice(cursor, match.index)) + original + label[0];
      result += secret && secret !== "null" ? '"***"' : secret;
      cursor = tokens.lastIndex;
    } else {
      const replacement = redactUiText(content);
      result += plainText(record.slice(cursor, match.index));
      result += replacement === content ? original : JSON.stringify(replacement);
      cursor = tokens.lastIndex;
    }
    if (standalone)
      return { end: start + tokens.lastIndex, text: result + record.slice(cursor, tokens.lastIndex) };
  }
  return { end: limit, text: result + plainText(record.slice(cursor)) };
}

/** Redact sensitive labels and structured records before applying shared audit redaction to plaintext. */
export function redactUiText(text: string): string {
  const markers = new RegExp(boundaries, "gm");
  let cursor = 0;
  let result = "";
  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const [marker, key, delimiter] = match;
    if (key) {
      const cookie = /^(?:set-)?cookies?$/i.test(key);
      if (!cookie && !sensitiveKey(key)) continue;
      const colon = delimiter.includes(":");
      const start = markers.lastIndex;
      const end = cookie && colon ? cookieHeader : colon || cookie ? lineTail : assignment;
      end.lastIndex = start;
      let stop = end.exec(text) ? end.lastIndex : start;
      if (text[start] === "{" || text[start] === "[") stop = Math.max(stop, compoundEnd(text, start));
      if (colon && (text[start] === '"' || text[start] === "'")) {
        assignment.lastIndex = start;
        if (assignment.exec(text)) stop = Math.max(stop, assignment.lastIndex);
      }
      if (stop === start) continue;
      const auth = /^authorization$/i.test(key) && colon;
      const scheme = auth ? /^(Bearer|Basic)[ \t]+/i.exec(text.slice(start, stop))?.[0] : undefined;
      result += plainText(text.slice(cursor, match.index)) + marker + (scheme ?? "") + "***";
      cursor = markers.lastIndex = stop;
    } else {
      const record = redactRecord(text, match.index, marker !== "{" && marker !== "[");
      result += plainText(text.slice(cursor, match.index)) + record.text;
      cursor = markers.lastIndex = record.end;
    }
  }
  return result + plainText(text.slice(cursor));
}

/** Redact strings, sensitive object members, and field names before JSON encoding. */
export function redactUiValue(value: unknown): unknown {
  if (typeof value === "string") return redactUiText(value);
  if (Array.isArray(value)) return value.map(redactUiValue);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => [
      redactUiText(key),
      sensitiveRuntimeKey(key) && content != null ? "***" : redactUiValue(content),
    ]),
  );
}
