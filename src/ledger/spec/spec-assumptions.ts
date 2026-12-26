import type { TaskReadAccess, SpecFrozenPayload } from "../base/types";

type Line = { number: number; text: string };
type Entry = {
  number: number;
  value: { status: "CONFIRMED" | "OPEN"; description: string; topic?: string };
};

const headingTitle = /^(?:Assumptions & Missing Inputs|假设与缺失输入)$/;
const example =
  "Add ## Assumptions & Missing Inputs (or ## 假设与缺失输入) with - NONE, " +
  "- CONFIRMED: <description>, - OPEN: <description>, or a Markdown table headed | Status | Description |.";

export function assumptionsGateEnabled(ledger: TaskReadAccess, taskId: string): boolean {
  const opened = ledger.db
    .query<{ payload_json: string }, [string]>(
      "SELECT payload_json FROM events WHERE task_id=? AND event_type='TASK_OPENED' ORDER BY seq LIMIT 1",
    )
    .get(taskId);
  return !!opened && JSON.parse(opened.payload_json)?.assumptions_gate === true;
}

function uncomment(text: string, continued: boolean) {
  if (continued) return { text: "", continued: !text.includes("-->") };
  const delimiter = /(?<!\\)(`+|<!--)/g;
  let visible = "";
  let offset = 0;
  for (let match = delimiter.exec(text); match; match = delimiter.exec(text)) {
    if (match[0] !== "<!--") {
      const closing = new RegExp("(?<!`)" + match[0] + "(?!`)", "g");
      closing.lastIndex = delimiter.lastIndex;
      if (closing.exec(text)) delimiter.lastIndex = closing.lastIndex;
      continue;
    }
    visible += text.slice(offset, match.index);
    const end = text.indexOf("-->", delimiter.lastIndex);
    if (end < 0) return { text: visible, continued: true };
    if (!visible.trim()) return { text: "", continued: false };
    offset = end + 3;
    delimiter.lastIndex = offset;
  }
  return { text: visible + text.slice(offset), continued: false };
}

function findSection(
  bytes: Buffer,
  fail: (number: number, explanation: string) => never,
  optionalSection: boolean,
) {
  let section: Line | undefined;
  let collecting = false;
  let continuedComment = false;
  let fence: { marker: string; indent: number } | undefined;
  const listIndents: number[] = [];
  let previous: Line | undefined;
  const body: Line[] = [];
  const lines = bytes
    .toString("utf8")
    .replace(/^\uFEFF/, "")
    .split(/\r\n?|\n/);

  function handleHeading(level: number, line: Line) {
    if (level > 2) return;
    collecting = false;
    if (level === 2 && headingTitle.test(line.text)) {
      if (section) fail(line.number, "duplicate assumptions section");
      section = line;
      collecting = true;
    }
  }

  for (const [index, line] of lines.entries()) {
    const number = index + 1;
    const indent = /^[ \t]*/.exec(line)![0];
    let column = 0;
    for (const char of indent) column += char === "\t" ? 4 - (column % 4) : 1;
    const text = line.slice(indent.length);
    while (text && listIndents.length && column < listIndents.at(-1)!) listIndents.pop();
    const listIndent = listIndents.at(-1) ?? 0;
    if (fence && text && column < fence.indent) fence = undefined;
    const item =
      !fence && !continuedComment && column - listIndent <= 3
        ? /^(?:[-+*]|\d{1,9}[.)]) {1,4}(?=\S)/.exec(text)
        : null;
    const prefixLength = item?.[0].length ?? 0;
    const contentColumn = column + prefixLength;
    const base = fence?.indent ?? (item ? contentColumn : listIndent);
    const marker =
      !continuedComment &&
      contentColumn >= base &&
      contentColumn - base <= 3 &&
      /^(`{3,}|~{3,})(.*)$/.exec(text.slice(prefixLength));
    if (fence || (marker && (marker[1][0] === "~" || !marker[2].includes("`")))) {
      if (fence) {
        if (
          marker &&
          marker[1][0] === fence.marker[0] &&
          marker[1].length >= fence.marker.length &&
          !marker[2].trim()
        )
          fence = undefined;
      } else if (marker) {
        fence = { marker: marker[1], indent: base };
      }
      previous = undefined;
      continue;
    }
    if (!continuedComment && (column - listIndent >= 4 || text.startsWith(">"))) {
      previous = undefined;
      continue;
    }
    const uncommented = uncomment(text, continuedComment);
    continuedComment = uncommented.continued;
    const visible = uncommented.text.trimEnd();
    if (!visible) {
      previous = undefined;
      continue;
    }

    const heading = listIndent === 0 ? /^(#{1,6})(?:[ \t]+|$)(.*)$/.exec(visible) : null;
    const setext = listIndent === 0 && previous && /^(=+|-+)$/.exec(visible);
    if (heading) {
      const title = heading[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      handleHeading(heading[1].length, { number, text: title });
      if (collecting && heading[1].length > 2) body.push({ number, text: visible });
      previous = undefined;
    } else if (setext && previous) {
      if (body.at(-1) === previous) body.pop();
      handleHeading(setext[1][0] === "=" ? 1 : 2, previous);
      previous = undefined;
    } else {
      if (item) listIndents.push(contentColumn);
      const current = { number, text: visible };
      if (collecting) body.push(current);
      previous = listIndent === 0 && /^[^\s#|>+*-]/.test(visible) ? current : undefined;
    }
  }
  if (!section) {
    if (optionalSection) return null;
    fail(1, "missing assumptions section");
  }
  if (!body.length) fail(section.number, "empty assumptions section");
  return body;
}

function tableCells(text: string) {
  const cells: string[] = [];
  let start = 0;
  for (const match of text.matchAll(/\\.|[|]/g)) {
    if (match[0] !== "|") continue;
    cells.push(text.slice(start, match.index));
    start = match.index + 1;
  }
  if (start < text.length) cells.push(text.slice(start));
  if (text.startsWith("|")) cells.shift();
  return cells.map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function readEntries(body: Line[], fail: (number: number, explanation: string) => never): Entry[] {
  function entry(line: Line, state: string, description: string, topic?: string): Entry {
    const status = state.toUpperCase();
    if (status !== "CONFIRMED" && status !== "OPEN") {
      fail(line.number, "invalid assumption status " + (state || "(empty)") + "; use CONFIRMED or OPEN");
    }
    if (!description) fail(line.number, "empty assumption description");
    return { number: line.number, value: { status, description, ...(topic && { topic }) } };
  }

  if (/^-[ \t]+/.test(body[0].text)) {
    return body.map((line) => {
      const item = /^-[ \t]+([^\s:：—–-]+)\s*[:：—–-]\s*(.*)$/.exec(line.text);
      if (!item) fail(line.number, "invalid assumption list item or mixed formats");
      return entry(line, item[1], item[2].trim());
    });
  }

  const [header, separator, ...rows] = body;
  const columns = tableCells(header.text).map((text) => text.toLowerCase());
  if (columns.length !== 2 && columns.length !== 3) {
    fail(header.number, "invalid assumptions table header or mixed formats");
  }
  const statusColumn = columns.findIndex((name) => name === "status" || name === "state" || name === "状态");
  // Without a named status column, use the order (Topic |) Status | Description.
  const status = statusColumn >= 0 ? statusColumn : columns.length === 2 ? 0 : 1;
  const details = columns.map((_, index) => index).filter((index) => index !== status);
  const topicColumn = details.find((index) => columns[index] === "topic" || columns[index] === "主题");
  const description =
    details.find((index) => columns[index] === "description" || columns[index] === "说明") ??
    details.findLast((index) => index !== topicColumn) ??
    details[0];
  const topic = details.find((index) => index !== description);
  const dividers = separator ? tableCells(separator.text) : [];
  if (dividers.length !== columns.length || dividers.some((cell) => !/^:?-+:?$/.test(cell))) {
    fail(separator?.number ?? header.number, "invalid assumptions table separator");
  }
  if (!rows.length) fail(separator.number, "empty assumptions table");
  return rows.map((line) => {
    const cells = tableCells(line.text);
    if (cells.length !== columns.length) {
      fail(line.number, "invalid assumptions table row or mixed formats");
    }
    return entry(line, cells[status], cells[description], topic === undefined ? undefined : cells[topic]);
  });
}

export function readSpecAssumptions(
  bytes: Buffer,
  document: string,
): NonNullable<SpecFrozenPayload["assumptions"]>;
/** A legacy requirement reconfirmation checks a declared assumptions section even without the opening gate. */
export function readSpecAssumptions(
  bytes: Buffer,
  document: string,
  optionalSection: true,
): NonNullable<SpecFrozenPayload["assumptions"]> | null;
export function readSpecAssumptions(
  bytes: Buffer,
  document: string,
  optionalSection = false,
): NonNullable<SpecFrozenPayload["assumptions"]> | null {
  function fail(number: number, explanation: string): never {
    throw new Error(document + ":" + number + ": " + explanation + ".\n" + example);
  }

  const body = findSection(bytes, fail, optionalSection);
  if (!body) return null;
  const none = /^(?:-[ \t]+)?(?:NONE|无)(?:(?:\s*([:：—–-])\s*|\s+)(.*))?$/i.exec(body[0].text);
  if (none) {
    if (body.length !== 1) fail(body[1].number, "NONE must be the only statement in the assumptions section");
    const description = none[2]?.trim();
    if (none[1] && !description) fail(body[0].number, "empty assumption description");
    return { status: "NONE", ...(description && { description }) };
  }

  const entries = readEntries(body, fail);
  const pending = entries.flatMap(({ number, value: item }) => {
    if (item.status !== "OPEN") return [];
    return [document + ":" + number + ": OPEN: " + (item.topic ? item.topic + ": " : "") + item.description];
  });
  if (pending.length) {
    throw new Error(
      pending.join("\n") +
        "\nObtain input from the operator and record the conclusion " +
        "in the spec body or mark the entry CONFIRMED before freezing again.",
    );
  }
  return entries.map(({ value }) => ({ ...value, status: "CONFIRMED" }));
}
