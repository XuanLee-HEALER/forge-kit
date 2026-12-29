import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readSync } from "node:fs";
import { sessionAuditRefresh } from "../audit-refresh";
import { createSha256, sha256Hex } from "../../shared/hash";
import { type ErrorScope, invalidRequest, notFound, UiError } from "../http/http-error";
import { projectMarkdown } from "../markdown/project";
import type { Instance } from "../../instance-registry/registry";
import { redactUiValue } from "../../instance-registry/response-redaction";
import { publicSessionId, type SessionScope, scopeInterval } from "./scope";
import {
  type BoundSessionFile,
  readBlock,
  scanSessionLines,
  SessionFileChanged,
  withSessionFile,
} from "./session-file";
import { openSession } from "./sessions";
import { oversizedMetadata } from "./transcript-metadata";
import {
  closesTurn,
  decodeTranscriptLine,
  itemLimit,
  jsonBytes,
  matchesText,
  opensTurn,
  type RawItem,
  rawItem,
  type StructuredItem,
  structuredItem,
  type TranscriptRecord,
  toolIdentity,
} from "./transcript-projection";

type Kind = "all" | "messages" | "tools" | "errors";
type Options = {
  view: "structured" | "raw";
  kind: Kind;
  cursor: string | null;
  q: string | null;
  limit: number;
};

type Snapshot = {
  version: 1;
  request: string;
  asOf: number;
  scope: string;
  file: string;
  size: number;
  end: number;
  prefix: string;
  after: number;
  offset: number;
  turn: number;
};

const secret = randomBytes(32);
const cursorLimit = 2 * 1024;
const responseLimit = 1024 * 1024;
const warningLimit = 32;
const pairLimit = 512;

function invalidCursor(scope?: ErrorScope) {
  return new UiError(
    400,
    "transcript_cursor_invalid",
    "This transcript page changed. Reload the first page.",
    true,
    scope,
  );
}

function unavailable() {
  return new UiError(
    404,
    "transcript_unavailable",
    "The session transcript is unavailable. Retry shortly.",
    true,
    "session",
  );
}

/** Apply transcript-specific validation after the shared route query parser checks names and duplicates. */
export function transcriptOptions(params: URLSearchParams): Options {
  if ([...params.values()].some((value) => value.includes("\0"))) throw invalidRequest();
  const view = params.get("view") ?? "structured";
  if (view !== "structured" && view !== "raw") throw invalidRequest();
  if (view === "raw" && params.has("kind")) throw invalidRequest();
  const kind = params.get("kind") ?? "all";
  if (kind !== "all" && kind !== "messages" && kind !== "tools" && kind !== "errors") throw invalidRequest();
  const rawLimit = params.get("limit") ?? "30";
  const limit = Number(rawLimit);
  if (!/^[0-9]+$/.test(rawLimit) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100)
    throw invalidRequest();
  const search = params.get("q");
  if (search !== null && Buffer.byteLength(search) > 512) throw invalidRequest();
  return { view, kind, cursor: params.get("cursor"), q: search?.trim() ? search.toLowerCase() : null, limit };
}

function signature(body: string) {
  return createHmac("sha256", secret).update(body).digest();
}

function encodeCursor(snapshot: Snapshot): string {
  // Hex excludes the JWT prefix recognized by the shared response redactor.
  const body = Buffer.from(JSON.stringify(snapshot)).toString("hex");
  return body + "." + signature(body).toString("hex");
}

/** Authenticate before decoding any cursor field. All embedded identities except offsets are digests. */
function decodeCursor(value: string, request: string): Snapshot {
  if (value.length > cursorLimit) throw invalidCursor();
  const encoded = /^((?:[0-9a-f]{2})+)\.([0-9a-f]{64})$/.exec(value);
  if (!encoded || encoded[0] !== value) throw invalidCursor();
  const [, body, mac] = encoded;
  if (!timingSafeEqual(signature(body), Buffer.from(mac, "hex"))) throw invalidCursor();
  try {
    const snapshot = JSON.parse(Buffer.from(body, "hex").toString("utf8")) as Snapshot;
    if (snapshot.version !== 1 || snapshot.request !== request) throw invalidCursor();
    return snapshot;
  } catch {
    throw invalidCursor();
  }
}

function fileIdentity(file: BoundSessionFile) {
  return sha256Hex(
    JSON.stringify([
      file.path,
      String(file.dev),
      String(file.ino),
      file.chain.map(({ path, dev, ino }) => [path, String(dev), String(ino)]),
    ]),
  );
}

function prefixDigest(fd: number, end: number) {
  const hash = createSha256();
  const buffer = Buffer.allocUnsafe(readBlock);
  let offset = 0;
  while (offset < end) {
    const count = readSync(fd, buffer, 0, Math.min(buffer.length, end - offset), offset);
    if (!count) throw new SessionFileChanged();
    hash.update(buffer.subarray(0, count));
    offset += count;
  }
  return hash.digest("hex");
}

function completeLineEnd(fd: number, end: number): number {
  const buffer = Buffer.allocUnsafe(readBlock);
  for (let stop = end; stop > 0; ) {
    const start = Math.max(0, stop - buffer.length);
    const length = stop - start;
    if (readSync(fd, buffer, 0, length, start) !== length) throw new SessionFileChanged();
    const newline = buffer.subarray(0, length).lastIndexOf(10);
    if (newline >= 0) return start + newline + 1;
    stop = start;
  }
  return 0;
}

type Position = { line: number; start: number; end: number };
type Pair = { call?: Position; output?: Position; ambiguous?: boolean };

function addPair(pair: Pair, call: boolean, position: Position) {
  const part = call ? "call" : "output";
  if (pair[part]) pair.ambiguous = true;
  else pair[part] = { line: position.line, start: position.start, end: position.end };
}

function ownedLines(
  fd: number,
  end: number,
  scope: SessionScope,
  visit: (record: TranscriptRecord, position: Position, interval: number) => unknown,
  warning?: (message: string) => void,
  from?: Pick<Snapshot, "offset" | "after">,
  onDenied?: () => void,
) {
  return scanSessionLines(fd, from?.offset ?? 0, end, (from?.after ?? 0) + 1, (line) => {
    const record = decodeTranscriptLine(line, line.oversized ? oversizedMetadata(fd, line) : undefined);
    if (!record) {
      if (line.oversized || line.text === null || line.text.trim())
        warning?.("A transcript record could not be read safely.");
      return;
    }
    const interval = scopeInterval(scope, record.ts);
    if (interval === null) {
      onDenied?.();
      if (
        record.ts === null ||
        scope.excluded.some(({ start, end: stop }) => {
          const time = Date.parse(record.ts!);
          return time >= start && time <= stop;
        })
      )
        warning?.("Transcript records without clear task ownership were omitted.");
      return;
    }
    return visit(record, line, interval);
  });
}

/** On a miss, check the same authorized snapshot for a bounded batch of upcoming calls. */
function refillPairs(
  fd: number,
  end: number,
  scope: SessionScope,
  pairs: Map<string, Pair>,
  first: Position,
) {
  pairs.clear();
  ownedLines(
    fd,
    end,
    scope,
    (record) => {
      const identity = toolIdentity(record);
      if (identity?.call) {
        pairs.set(sha256Hex(identity.id), {});
        if (pairs.size >= pairLimit) return false;
      }
    },
    undefined,
    { offset: first.start, after: first.line - 1 },
  );
  ownedLines(fd, end, scope, (record, position) => {
    const identity = toolIdentity(record);
    if (!identity) return;
    const pair = pairs.get(sha256Hex(identity.id));
    if (pair && !pair.ambiguous) addPair(pair, identity.call, position);
  });
}

function toolOutput(
  fd: number,
  end: number,
  scope: SessionScope,
  record: TranscriptRecord,
  position: Position,
  pairs: Map<string, Pair>,
  note: (message: string) => void,
): TranscriptRecord | null {
  const id = toolIdentity(record);
  if (!id?.call) return null;
  const key = sha256Hex(id.id);
  let pair = pairs.get(key);
  if (!pair) {
    refillPairs(fd, end, scope, pairs, position);
    pair = pairs.get(key);
  }
  if (pair?.ambiguous) {
    note("A tool result could not be paired with a unique call.");
    return null;
  }
  if (pair?.call?.line !== record.line || !pair.output) return null;
  let result: TranscriptRecord | null = null;
  scanSessionLines(fd, pair.output.start, pair.output.end, pair.output.line, (line) => {
    result = decodeTranscriptLine(line);
  });
  return result;
}

type TranscriptPage =
  | { items: RawItem[]; next_cursor: string | null }
  | { items: StructuredItem[]; next_cursor: string | null; total_encrypted: number; warnings: string[] };

function readPage(
  fd: number,
  file: BoundSessionFile,
  scope: SessionScope,
  initial: Omit<Snapshot, "end" | "prefix" | "after" | "offset" | "turn">,
  cursor: Snapshot | null,
  options: Options,
  warnings: readonly string[],
) {
  const diagnostics = new Map<string, string>();
  let warningBytes = 0;
  const note = (message: string) => {
    if (diagnostics.size < warningLimit && !diagnostics.has(message)) {
      const safe = redactUiValue(message) as string;
      diagnostics.set(message, safe);
      warningBytes += jsonBytes(safe) + 1;
    }
  };
  for (const warning of warnings) note(warning);
  let encrypted = 0;
  const pairs = new Map<string, Pair>();
  const structured = options.view === "structured";
  const scanEnd = cursor?.end ?? file.size;
  const prefix = cursor ? prefixDigest(fd, scanEnd) : null;
  if (cursor && prefix !== cursor.prefix) throw invalidCursor("session");
  const completeEnd = cursor?.end ?? completeLineEnd(fd, scanEnd);
  if (structured) {
    ownedLines(
      fd,
      completeEnd,
      scope,
      (record, position) => {
        if (record.encrypted) encrypted++;
        if (options.kind === "messages") return;
        const identity = toolIdentity(record);
        if (!identity) return;
        const key = sha256Hex(identity.id);
        let pair = pairs.get(key);
        if (!pair) {
          if (pairs.size >= pairLimit) return;
          pair = {};
          pairs.set(key, pair);
        }
        addPair(pair, identity.call, position);
      },
      note,
    );
  }

  const snapshot = cursor ?? {
    ...initial,
    end: completeEnd,
    prefix: prefixDigest(fd, completeEnd),
    after: 0,
    offset: 0,
    turn: 0,
  };
  let last = { after: snapshot.after, offset: snapshot.offset, turn: snapshot.turn };
  let next: string | null = null;
  let turn = snapshot.turn;
  let reasoningCount = 0;
  let previousInterval: number | null = null;
  let itemBytes = 0;
  const rawItems: RawItem[] = [];
  const structuredItems: StructuredItem[] = [];
  ownedLines(
    fd,
    snapshot.end,
    scope,
    (record, position, interval) => {
      const openedTurn = opensTurn(record);
      if (openedTurn) turn++;
      const closedTurn = structured && closesTurn(record);
      if (openedTurn || closedTurn || interval !== previousInterval) reasoningCount = 0;
      previousInterval = interval;

      // Attribute in source order, including the boundaries and results hidden by filters.
      if (structured && record.encrypted) {
        if (!closedTurn) reasoningCount++;
        return;
      }
      const eligibleKind = !structured || matchesKind(record, options.kind);
      const item = structured
        ? structuredItem(
            record,
            turn,
            eligibleKind && record.kind === "tool_call"
              ? toolOutput(fd, snapshot.end, scope, record, position, pairs, note)
              : null,
            reasoningCount,
          )
        : rawItem(record);
      if (!item) return;
      reasoningCount = 0;
      if (!eligibleKind || !matchesText(item, options.q)) return;
      if (structured && options.kind === "errors" && !record.failed && !("failed" in item && item.failed))
        return;
      if (rawItems.length + structuredItems.length >= options.limit) {
        next = encodeCursor({ ...snapshot, ...last });
        return false;
      }

      const safe = redactUiValue(item) as typeof item;
      let bytes = jsonBytes(safe);
      if ("kind" in safe && safe.kind === "agent_message" && typeof safe.text === "string") {
        const fieldBytes = ',"markdown":'.length;
        const markdown = projectMarkdown(safe.text, itemLimit - bytes - fieldBytes);
        if (markdown !== undefined) {
          safe.markdown = markdown;
          bytes = jsonBytes(safe);
        }
      }
      bytes++;
      // Reserve the cursor and fixed envelope before adding the next visible item.
      if (itemBytes + bytes + warningBytes + cursorLimit + 512 > responseLimit) {
        next = encodeCursor({ ...snapshot, ...last });
        return false;
      }
      if ("kind" in safe) structuredItems.push(safe);
      else rawItems.push(safe);
      itemBytes += bytes;
      last = { after: position.line, offset: position.end, turn };
    },
    undefined,
    snapshot,
    () => {
      reasoningCount = 0;
    },
  );
  const page: TranscriptPage = structured
    ? {
        items: structuredItems,
        next_cursor: next,
        total_encrypted: encrypted,
        warnings: [...diagnostics.values()],
      }
    : { items: rawItems, next_cursor: next };
  return { page, snapshot };
}

function matchesKind(record: TranscriptRecord, kind: Kind): boolean {
  if (kind === "messages") return record.kind === "user_message" || record.kind === "agent_message";
  if (kind === "tools") return record.kind === "tool_call";
  if (kind === "errors") return record.kind === "tool_call" || (record.kind === "lifecycle" && record.failed);
  return true;
}

/** Authorize afresh for both views, authenticate the source snapshot, and return one bounded page. */
export function sessionTranscript(
  instance: Instance,
  taskId: string,
  sessionId: string,
  options: Options,
): TranscriptPage {
  if (!publicSessionId(sessionId)) throw notFound(undefined, "session");
  const { view, kind, q, limit } = options;
  const request = sha256Hex(
    JSON.stringify([
      instance.id,
      instance.root,
      instance.registered_at,
      taskId,
      sessionId,
      view,
      kind,
      q,
      limit,
    ]),
  );
  const cursor = options.cursor === null ? null : decodeCursor(options.cursor, request);
  const asOf = cursor?.asOf ?? Date.now();
  const refresh = sessionAuditRefresh();
  try {
    const authorization = openSession(instance, taskId, sessionId, asOf, refresh);
    const { file, scope, warnings } = authorization;
    const identity = fileIdentity(file);
    if (cursor && (scope.digest !== cursor.scope || identity !== cursor.file || file.size < cursor.size))
      throw invalidCursor("session");
    const initial = {
      version: 1 as const,
      request,
      asOf,
      scope: scope.digest,
      file: identity,
      size: file.size,
    };
    const { page, snapshot } = withSessionFile(file, (fd) =>
      readPage(fd, file, scope, initial, cursor, options, warnings),
    );

    const refreshed = openSession(instance, taskId, sessionId, asOf, refresh);
    const latest = refreshed.file;
    if (
      refreshed.scope.digest !== scope.digest ||
      fileIdentity(latest) !== identity ||
      latest.size < snapshot.size
    )
      throw new SessionFileChanged();
    if (
      (latest.ctime !== file.ctime || latest.mtime !== file.mtime) &&
      withSessionFile(latest, (fd) => prefixDigest(fd, snapshot.end)) !== snapshot.prefix
    )
      throw new SessionFileChanged();
    return page;
  } catch (error) {
    if (cursor && error instanceof SessionFileChanged) throw invalidCursor("session");
    if (cursor && error instanceof UiError && error.status === 404) throw invalidCursor(error.scope);
    if (
      error instanceof SessionFileChanged ||
      (error instanceof Error && "code" in error && !(error instanceof UiError))
    )
      throw unavailable();
    throw error;
  }
}
