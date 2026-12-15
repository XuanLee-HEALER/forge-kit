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
const nextLine = /\r?\n([ \t]*)([^\r\n]*)/y;
const authorizationScheme = /\s*(?:Bearer|Basic)\s+/iy;
const basicScheme = /\s*Basic\s+/iy;
const horizontalSeparator = /[ \t]*:[ \t]*/y;
const yamlBlock = /[|>](?:[+-][1-9]?|[1-9][+-]?)?(?=[ \t]*(?:#|\r?\n|$))/y;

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

/** Include indented continuation lines and intervening blanks, stopping at the next peer line. */
function continuationEnd(text: string, end: number, indent: number): number {
  nextLine.lastIndex = end;
  for (let line = nextLine.exec(text); line; line = nextLine.exec(text)) {
    if (!line[2]) continue;
    if (line[1].length <= indent) break;
    end = nextLine.lastIndex;
  }
  return end;
}

function fieldIndent(text: string, index: number): number {
  const start = text.lastIndexOf("\n", index - 1) + 1;
  return /^[ \t]*(?:-[ \t]+)?/.exec(text.slice(start, index))![0].length;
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

type TextMask = (redacted: string) => string;

/** Redact quoted fields in JSON, JSONL and embedded records without reformatting other values. */
function redactRecord(
  text: string,
  start: number,
  standalone: boolean,
  maskText?: TextMask,
): { end: number; text: string } {
  const limit = standalone ? text.length : compoundEnd(text, start);
  const record = text.slice(start, limit);
  const tokens = new RegExp(quoted, "g");
  const redactSpan = (span: string) => {
    const redacted = plainText(span);
    return maskText ? maskText(redacted) : redacted;
  };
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
      const maskedLabel = maskText ? maskText(content) : content;
      result +=
        redactSpan(record.slice(cursor, match.index)) +
        (maskedLabel === content ? original : JSON.stringify(maskedLabel)) +
        label[0];
      result += secret && secret !== "null" ? '"***"' : secret;
      cursor = tokens.lastIndex;
    } else {
      const replacement = redactText(content, maskText);
      result += redactSpan(record.slice(cursor, match.index));
      result += replacement === content ? original : JSON.stringify(replacement);
      cursor = tokens.lastIndex;
    }
    if (standalone)
      return { end: start + tokens.lastIndex, text: result + record.slice(cursor, tokens.lastIndex) };
  }
  return { end: limit, text: result + redactSpan(record.slice(cursor)) };
}

type PlainField = { start: number; end: number; scheme?: string; protectBoundary?: boolean };

/** Find a sensitive plaintext value, including its indented continuation or unfinished compound. */
function plainField(text: string, match: RegExpExecArray, start: number): PlainField | undefined {
  const [marker, key, delimiter] = match;
  if (!key) {
    if (!/^["']/.test(marker) || !sensitiveRuntimeKey(decodedString(marker))) return;
    horizontalSeparator.lastIndex = start;
    if (!horizontalSeparator.test(text)) return;
    start = horizontalSeparator.lastIndex;
    lineTail.lastIndex = start;
    const lineEnd = lineTail.test(text) ? lineTail.lastIndex : start;
    const end = continuationEnd(text, lineEnd, fieldIndent(text, match.index));
    yamlBlock.lastIndex = start;
    if (end > lineEnd || yamlBlock.test(text)) return { start, end };
    return;
  }

  const cookie = /^(?:set-)?cookies?$/i.test(key);
  if (!cookie && !sensitiveKey(key)) return;
  const colon = delimiter.includes(":");
  const authorization = /^authorization$/i.test(key);
  authorizationScheme.lastIndex = start;
  const scheme = authorization ? authorizationScheme.exec(text)?.[0] : undefined;
  const value = start + (scheme?.length ?? 0);
  const boundary = colon || cookie || scheme ? lineTail : assignment;
  boundary.lastIndex = value;
  let end = boundary.test(text) ? boundary.lastIndex : value;
  if (colon || cookie) end = continuationEnd(text, end, cookie ? 0 : fieldIndent(text, match.index));

  const compoundValue = text[start] === "{" || text[start] === "[";
  if (compoundValue) end = Math.max(end, compoundEnd(text, start));
  if (colon && (text[start] === '"' || text[start] === "'")) {
    assignment.lastIndex = start;
    if (assignment.test(text)) end = Math.max(end, assignment.lastIndex);
  }
  if (start === end) return;
  basicScheme.lastIndex = start;
  return {
    start,
    end,
    scheme: colon && scheme && !/[\r\n]/.test(scheme) ? scheme : undefined,
    // Shared shell masking consumes the first word of an assignment. Keep a
    // Basic credential or compound together before it loses its boundary.
    protectBoundary: !colon && (compoundValue || (authorization && basicScheme.test(text))),
  };
}

/** Run shared audit redaction on a continuous plaintext span before masking UI-specific fields. */
function redactPlainText(source: string, hasPlainFields: boolean): string {
  if (!hasPlainFields) return plainText(source);
  const text = redactAuditText(source);
  const markers = new RegExp(String.raw`${plainLabel}|(?:${quoted})(?=[ \t]*:)`, "g");
  let cursor = 0;
  let result = "";
  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const field = plainField(text, match, markers.lastIndex);
    if (!field) continue;
    result += text.slice(cursor, field.start) + (field.scheme ?? "") + "***";
    cursor = markers.lastIndex = field.end;
  }
  return redactAuditOutputLabels(result + text.slice(cursor));
}

/** Keep JSON structure intact and redact each complete plaintext span or decoded string. */
export function redactUiText(text: string): string {
  return redactText(text);
}

/** Apply optional path masking after credential redaction and before re-encoding JSON strings. */
function redactText(text: string, maskText?: TextMask): string {
  const markers = new RegExp(boundaries, "gm");
  let cursor = 0;
  let plain = "";
  let hasPlainFields = false;
  let result = "";
  const redactSpan = () => {
    const redacted = redactPlainText(plain, hasPlainFields);
    return maskText ? maskText(redacted) : redacted;
  };
  for (let match = markers.exec(text); match; match = markers.exec(text)) {
    const field = plainField(text, match, markers.lastIndex);
    if (field) {
      if (field.protectBoundary) {
        plain += text.slice(cursor, field.start) + "***";
        cursor = field.end;
      } else hasPlainFields = true;
      markers.lastIndex = field.end;
      continue;
    }
    if (match[1]) continue;
    const marker = match[0];
    const record = redactRecord(text, match.index, marker !== "{" && marker !== "[", maskText);
    plain += text.slice(cursor, match.index);
    result += redactSpan() + record.text;
    plain = "";
    hasPlainFields = false;
    cursor = markers.lastIndex = record.end;
  }
  plain += text.slice(cursor);
  return result + redactSpan();
}

/** Redact strings, sensitive object members, and field names before JSON encoding. */
export function redactUiValue(value: unknown, maskText?: TextMask): unknown {
  return redactValue(value, maskText);
}

export type ArchiveIdentifiers =
  | "identifier"
  | "identifier_keys"
  | [ArchiveIdentifiers]
  | { readonly [key: string]: ArchiveIdentifiers };

/** Reserve identifier masking for declared strings or map keys at their projected locations. */
function redactValue(
  value: unknown,
  maskText?: TextMask,
  maskIdentifier?: TextMask,
  identifiers?: ArchiveIdentifiers,
): unknown {
  if (typeof value === "string")
    return identifiers === "identifier" && maskIdentifier
      ? maskIdentifier(redactUiText(value))
      : redactText(value, maskText);
  if (Array.isArray(value))
    return value.map((item) =>
      redactValue(item, maskText, maskIdentifier, Array.isArray(identifiers) ? identifiers[0] : undefined),
    );
  if (value === null || typeof value !== "object") return value;
  const fields = typeof identifiers === "object" && !Array.isArray(identifiers) ? identifiers : undefined;
  return Object.fromEntries(
    Object.entries(value).map(([key, content]) => [
      identifiers === "identifier_keys" && maskIdentifier
        ? maskIdentifier(redactUiText(key))
        : redactText(key, maskText),
      sensitiveRuntimeKey(key) && content != null
        ? "***"
        : redactValue(
            content,
            maskText,
            maskIdentifier,
            fields && Object.hasOwn(fields, key) ? fields[key] : undefined,
          ),
    ]),
  );
}

const explicitPathStart = String.raw`file:\/\/\/|[A-Za-z]:[\\/]|\\\\`;
const doubleSlashStart = String.raw`\/\/(?![\/\s])`;
const posixPathStart = String.raw`\/(?![\/<>\s])`;
const absolutePathStart = String.raw`(?:${explicitPathStart}|${doubleSlashStart}|${posixPathStart})`;
const barePathStart = String.raw`(?<![\w.\/\\%~+<-])(?:${explicitPathStart})|(?<![\w.\/\\%~+<:-])${doubleSlashStart}|(?<![\p{L}\p{M}\p{N}\p{Pc}.\/\\%~+<-])${posixPathStart}`;
// A slash next to prose needs a second component before it can be distinguished
// from a slash used to join words.
const adjacentPathStart = String.raw`(?<=[\p{Script=Han}\p{M}])\/(?=[^\/\r\n"'\x60<>()[\]{},;!?，。；！？：、（）【】“”‘’「」『』]+(?<![ \t])${posixPathStart})`;
const unquotedPathPart = String.raw`[^\r\n"'\x60<>()[\]{},;!?，。；！？：、（）【】“”‘’「」『』]|\([^\r\n()]*\)`;
const httpMethod = String.raw`\b(?:GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|CONNECT|TRACE)[ \t]+`;
const httpRoute = String.raw`\/(?:[A-Za-z0-9][\w.~\-]*(?:\/[A-Za-z0-9][\w.~\-]*)*\/?)?`;
const httpStatus = String.raw`[ \t]+(?:(?:返回(?:状态码)?|returned|status(?:[ \t]+code)?|HTTP(?:\/\d(?:\.\d)?)?)[：:]?[ \t]*)?[1-5]\d{2}\b`;
// Quoted paths can include punctuation. In unquoted prose, include spaces up
// to the next delimiter. A request method and status delimit an HTTP route.
const archivedPath = new RegExp(
  String.raw`(["'\x60])(${absolutePathStart}[^\r\n]*?)\1|([“‘「『])(${absolutePathStart}[^\r\n”’」』]*)[”’」』]|(${httpMethod})(${httpRoute})(?=${httpStatus})|(?:${barePathStart}|${adjacentPathStart})(?:${unquotedPathPart})+`,
  "gu",
);
const absoluteIdentifier = new RegExp(String.raw`^(?:${absolutePathStart})`, "u");

/** Mask archived paths after credential redaction has consumed complete values. */
export function redactArchivedUiValue<T>(root: string, value: T, identifiers?: ArchiveIdentifiers): T {
  const maskRoot = (text: string) => (root.length > 1 ? text.replaceAll(root, "[workbench]") : text);
  const workbenchPath = (path: string) => {
    const local = path.replace(/^file:\/\//, "").trimEnd();
    return root.length > 1 && (local === root || local.startsWith(root + "/"));
  };
  const maskText: TextMask = (text) =>
    maskRoot(
      text.replace(archivedPath, (match, quote, quotedPath, cjkQuote, cjkPath, method, route) => {
        const path = quotedPath ?? cjkPath ?? route ?? match;
        const workbench = workbenchPath(path);
        const replacement = workbench ? "[workbench]" : "[redacted path]";
        // A multi-segment route can also be a private path. Keep the method and status.
        if (method)
          return workbench || route.replace(/\/$/, "").includes("/", 1) ? method + replacement : match;
        const opening = quote ?? cjkQuote;
        return opening
          ? opening + replacement + match.at(-1)
          : replacement + (path.match(/\s+$/u)?.[0] ?? "");
      }),
    );
  const maskIdentifier: TextMask = (text) => {
    const path = text.trim();
    if (!absoluteIdentifier.test(path)) return maskRoot(text);
    return workbenchPath(path) ? "[workbench]" : "[redacted path]";
  };
  return redactValue(value, maskText, maskIdentifier, identifiers) as T;
}
