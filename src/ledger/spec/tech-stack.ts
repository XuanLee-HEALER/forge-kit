import { createSha256 } from "../../shared/hash";
import { canonicalRepoPath } from "../../workbench/config";
import type { TechStackRule } from "../../workbench/instance";
import { getActiveDecisions } from "./decision-queries";
import type { LedgerReader, TechStackCheck } from "../base/types";

type Rule = TechStackRule & { repo: string };
type Declaration = Omit<TechStackCheck, "decision_seq">;

export function isTechStackDecisionKey(root: string, key: string): boolean {
  const match = /^stack:([^\0\r\n]+):[a-zA-Z0-9][a-zA-Z0-9_-]*$/.exec(key);
  return !!match && match[0] === key && canonicalRepoPath(root, match[1]) === match[1];
}

const listSeparator = /[：:—]|[ \t]+-(?=[ \t]|$)/;
const tableSeparator = /^\|(?:\s*:?-+:?\s*\|){3}$/;
const shellQuote = (value: string) =>
  /^[A-Za-z0-9._/:-]+$/.test(value) ? value : "'" + value.replaceAll("'", "'\\''") + "'";

function parseRow(
  text: string,
  following: string | undefined,
  startsTable: boolean,
  location: string,
  knownNames: string[],
) {
  const line = text.trim();
  if (line.startsWith("|")) {
    if (tableSeparator.test(line) || (startsTable && following && tableSeparator.test(following.trim())))
      return;
    const match = /^\|([^|]*)\|([^|]*)\|((?:\\\||[^|])*)\|$/.exec(line);
    if (!match)
      throw new Error(`${location}: invalid tech stack table row; expected | rule | status | reason |`);
    return match.slice(1).map((cell) => cell.trim());
  }
  if (!/^-\s/.test(line)) return;
  const body = line.slice(1).trimStart();
  // Match configured names before separators. Repository names can themselves contain spaces and colons.
  const knownName = knownNames.find(
    (name) => body.startsWith(name) && /^[ \t]*[:：—-]/.test(body.slice(name.length)),
  );
  const remainder = body.slice(knownName?.length ?? 0);
  const split = knownName ? /^[ \t]*[:：—-]/.exec(remainder) : listSeparator.exec(remainder);
  if (!split) throw new Error(`${location}: invalid tech stack list item; expected - rule: status — reason`);
  const rest = remainder.slice(split.index + split[0].length).trimStart();
  const reason = /[：:—-]/.exec(rest);
  return [
    knownName ?? body.slice(0, split.index).trim(),
    (reason ? rest.slice(0, reason.index) : rest).trim(),
    reason ? rest.slice(reason.index + reason[0].length).trim() : "",
  ];
}

function sectionLines(bytes: Buffer, document: string) {
  const lines: Array<{ offset: number; number: number; text: string }> = [];
  let sectionStart: number | undefined;
  let sectionEnd = bytes.length;
  let inSection = false;
  let listIndent = 0;
  let fence: { marker: string; baseIndent: number } | undefined;
  for (let offset = 0, number = 1; offset < bytes.length; number++) {
    const newline = bytes.indexOf(10, offset);
    const end = newline === -1 ? bytes.length : newline + 1;
    const line = bytes.toString("utf8", offset, end).replace(/\r?\n$/, "");
    const start = offset;
    offset = end;
    const indent = /^[ \t]*/.exec(line)![0];
    let column = 0;
    for (const char of indent) column += char === "\t" ? 4 - (column % 4) : 1;
    const text = line.slice(indent.length);
    if (text && column < listIndent) listIndent = 0;
    if (fence && text && column < fence.baseIndent) fence = undefined;
    const item = !fence && column - listIndent <= 3 ? /^(?:[-+*]|\d{1,9}[.)]) {1,4}(?=\S)/.exec(text) : null;
    const prefixLength = item ? item[0].length : 0;
    const contentColumn = column + prefixLength;
    if (item && listIndent === 0) listIndent = contentColumn;
    // Treat a fence after a list marker like any other fence at the item's content indentation.
    const baseIndent = fence?.baseIndent ?? (item ? contentColumn : listIndent);
    const marker =
      contentColumn >= baseIndent &&
      contentColumn - baseIndent <= 3 &&
      /^(`{3,}|~{3,})(.*)$/.exec(text.slice(prefixLength));
    if (fence) {
      if (
        marker &&
        marker[1][0] === fence.marker[0] &&
        marker[1].length >= fence.marker.length &&
        !marker[2].trim()
      )
        fence = undefined;
      continue;
    }
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = { marker: marker[1], baseIndent };
      continue;
    }
    // Ignore indented code and nested examples before row parsing trims whitespace.
    if (column >= 4) continue;
    const heading = /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(line);
    if (heading && heading[1].length <= 2) {
      const title = heading[2].replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
      if (heading[1].length === 2 && /^(Tech Stack Check|技术选型核对)$/i.test(title)) {
        if (sectionStart !== undefined)
          throw new Error(`${document}:${number}: duplicate Tech Stack Check section`);
        sectionStart = start;
        inSection = true;
      } else if (inSection) {
        sectionEnd = start;
        inSection = false;
      }
      continue;
    }
    if (inSection) {
      const previous = lines.at(-1);
      if (
        /^ {0,3}(?:=+|-+)[ \t]*$/.test(line) &&
        previous?.number === number - 1 &&
        /^ {0,3}[^\s#|>+-]/.test(previous.text)
      ) {
        sectionEnd = previous.offset;
        inSection = false;
        lines.pop();
      } else {
        lines.push({ offset: start, number, text: line });
      }
    }
  }
  return { lines, sectionStart, sectionEnd };
}

/**
 * Read one supported declaration per applicable rule and return them in rule order, with a
 * digest of the original bytes outside the section. Invalid, ambiguous or missing entries throw
 * with the document location.
 */
export function readTechStackSection(root: string, bytes: Buffer, document: string, rules: Rule[]) {
  const byKey = new Map<string, Rule>();
  const byId = new Map<string, string[]>();
  for (const rule of rules) {
    const key = `${rule.repo}/${rule.id}`;
    byKey.set(key, rule);
    const options = byId.get(rule.id) ?? [];
    options.push(key);
    byId.set(rule.id, options);
  }

  const { lines, sectionStart, sectionEnd } = sectionLines(bytes, document);
  const knownNames = [...byKey.keys(), ...byId.keys()].sort((a, b) => b.length - a.length);
  const declarations = new Map<string, Declaration>();
  for (const [index, line] of lines.entries()) {
    const location = `${document}:${line.number}`;
    const next = lines[index + 1];
    const previous = lines[index - 1];
    const cells = parseRow(
      line.text,
      next?.number === line.number + 1 ? next.text : undefined,
      previous?.number !== line.number - 1 || !previous.text.trimStart().startsWith("|"),
      location,
      knownNames,
    );
    if (!cells) continue;
    const [name, state, reason] = cells;
    const slash = name.lastIndexOf("/");
    const options = byId.get(name) ?? [];
    if (slash === -1 && options.length > 1)
      throw new Error(
        `${location}: ambiguous tech stack rule ${name}; use <repo>/<id>: ${options.join(", ")}`,
      );
    const key =
      slash > 0 ? `${canonicalRepoPath(root, name.slice(0, slash))}/${name.slice(slash + 1)}` : options[0];
    const rule = byKey.get(key);
    if (!rule) throw new Error(`${location}: unknown tech stack rule ${name || "(empty)"}; use <repo>/<id>`);
    if (declarations.has(key)) throw new Error(`${location}: duplicate tech stack rule ${key}`);
    const status = state.toUpperCase();
    if (status !== "USE" && status !== "N/A" && status !== "DEVIATE")
      throw new Error(
        `${location}: invalid tech stack status ${state || "(empty)"} for ${key}; use USE, N/A, or DEVIATE`,
      );
    if (!reason) throw new Error(`${location}: tech stack rule ${key} requires a nonempty reason`);
    declarations.set(key, { repo: rule.repo, id: rule.id, status, reason });
  }

  const missing = [...byKey].filter(([key]) => !declarations.has(key));
  if (missing.length) {
    const details = missing.map(([key, rule]) => `- ${key}: when ${rule.when}; prefer ${rule.prefer}`);
    throw new Error(
      `${document}: missing Tech Stack Check declarations:\n${details.join("\n")}\n` +
        "Add each rule under ## Tech Stack Check as - <repo>/<id>: USE|N/A|DEVIATE — <reason>.",
    );
  }

  // Keep surrounding bytes exactly as read, including original line endings.
  const before = bytes.subarray(0, sectionStart ?? 0);
  const after = bytes.subarray(sectionEnd);
  const outsideSha256 = createSha256().update(`${before.length}:`).update(before).update(after).digest("hex");
  return { declarations: [...byKey.keys()].map((key) => declarations.get(key)!), outsideSha256 };
}

export function resolveTechStackChecks(
  ledger: LedgerReader,
  taskId: string,
  declarations: Declaration[],
): TechStackCheck[] {
  const decisions = declarations.some((d) => d.status === "DEVIATE")
    ? getActiveDecisions(ledger.db, taskId)
    : [];
  return declarations.map((declaration) => {
    if (declaration.status !== "DEVIATE") return { ...declaration, decision_seq: null };
    const key = `stack:${declaration.repo}:${declaration.id}`;
    const decision = decisions.findLast(
      (item) => item.event_type === "DECISION_RECORDED" && item.key === key,
    );
    if (typeof decision?.summary !== "string" || !decision.summary.trim()) {
      throw new Error(
        `Tech stack rule ${declaration.repo}/${declaration.id} is marked DEVIATE without an operator decision. ` +
          "Explain why prefer cannot meet the requirement and obtain approval for the proposed alternative, then run " +
          `forge ledger decide ${shellQuote(taskId)} --key ${shellQuote(key)} --summary "<原因与获批替代方案>"`,
      );
    }
    return { ...declaration, decision_seq: decision.seq };
  });
}
