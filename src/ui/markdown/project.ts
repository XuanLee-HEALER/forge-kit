import {
  angleMarker,
  appendInlineLinks,
  decodeDestination,
  markAngleLinks,
  markWebLinks,
  publicHref,
} from "./links";
import {
  type MarkdownAlign,
  markdownDepthLimit,
  type MarkdownLevel,
  type MarkdownNode,
  markdownNodeLimit,
} from "./nodes";
import { markTableRows } from "./table-rows";

type NativeNode = string | { type: string | symbol; props: Record<string, unknown> };
type NativeElement = Exclude<NativeNode, string>;
const fragment = Symbol.for("react.fragment");
const nativeTableCellLimit = 4 * markdownNodeLimit;
const blockTags = new Set([
  "p",
  "blockquote",
  "ul",
  "ol",
  "pre",
  "hr",
  "table",
  "html",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
]);

function nativeChildren(node: NativeElement): NativeNode[] {
  return Array.isArray(node.props.children) ? node.props.children : [];
}

function nativeText(node: NativeElement): string {
  return nativeChildren(node)
    .map((child) => {
      if (typeof child !== "string") throw new Error("Expected Markdown text");
      return child;
    })
    .join("");
}

/** Append text compactly and count each emitted leaf or container against the wire node budget. */
function appendNode(out: MarkdownNode[], node: MarkdownNode, count: () => void) {
  if (typeof node === "string") {
    if (!node) return;
    const previous = out[out.length - 1];
    if (typeof previous === "string") {
      out[out.length - 1] = previous + node;
      return;
    }
  }
  count();
  out.push(node);
}

function hasTag(node: NativeNode | undefined, type: string): node is NativeElement {
  return typeof node === "object" && node.type === type;
}

/** Use the wider parse only when it agrees with the original table, including its shared cells. */
function restoreTableRows(original: NativeElement, wide: NativeElement, end: string) {
  const [oldHead, oldBody] = nativeChildren(original);
  const [newHead, newBody] = nativeChildren(wide);
  if (
    !hasTag(oldHead, "thead") ||
    !hasTag(newHead, "thead") ||
    !hasTag(oldBody, "tbody") ||
    !hasTag(newBody, "tbody")
  )
    return;
  const [oldHeader] = nativeChildren(oldHead);
  const [newHeader] = nativeChildren(newHead);
  if (!hasTag(oldHeader, "tr") || !hasTag(newHeader, "tr")) return;
  const header = nativeChildren(oldHeader);
  const extended = nativeChildren(newHeader);
  const headerEnd = extended[header.length];
  if (
    !hasTag(headerEnd, "th") ||
    nativeText(headerEnd) !== end ||
    JSON.stringify(extended.slice(0, header.length)) !== JSON.stringify(header)
  )
    return;

  const rows = nativeChildren(oldBody);
  const expanded = nativeChildren(newBody);
  if (rows.length !== expanded.length) return;
  const adjusted: NativeElement[] = [];
  for (const [i, row] of rows.entries()) {
    const candidate = expanded[i];
    if (!hasTag(row, "tr") || !hasTag(candidate, "tr")) return;
    const old = nativeChildren(row);
    const cells = nativeChildren(candidate);
    const last = cells.findLastIndex(
      (cell) => hasTag(cell, "td") && nativeChildren(cell).length === 1 && nativeChildren(cell)[0] === end,
    );
    if (last === -1) return;
    const shared = Math.min(last, old.length);
    if (JSON.stringify(cells.slice(0, shared)) !== JSON.stringify(old.slice(0, shared))) return;
    if (old.slice(last).some((cell) => !hasTag(cell, "td") || nativeChildren(cell).length !== 0)) return;
    adjusted.push({ type: "tr", props: { children: cells.slice(0, last) } });
  }
  oldBody.props.children = adjusted;
}

/** Pair native tables by position, ignoring unmatched structures from the supplemental parse. */
function restoreTables(root: NativeElement, wide: NativeElement, end: string, depth = 1) {
  if (depth > markdownDepthLimit || root.type !== wide.type) return;
  if (root.type === "table") return restoreTableRows(root, wide, end);
  const actual = nativeChildren(root);
  const candidates = nativeChildren(wide);
  if (actual.length !== candidates.length) return;
  for (const [i, candidate] of candidates.entries()) {
    if (typeof candidate === "string") continue;
    const node = actual[i];
    if (typeof node === "object") restoreTables(node, candidate, end, depth + 1);
  }
}

/** Bun treats a terminal task marker as checked even if no paragraph content follows it. */
function restoreEmptyTasks(root: NativeElement, plain: NativeElement, depth = 1) {
  if (depth > markdownDepthLimit || root.type !== plain.type) return;
  const actual = nativeChildren(root);
  const candidates = nativeChildren(plain);
  if (root.type === "li" && typeof root.props.checked === "boolean") {
    const [first] = actual;
    const [plainFirst] = candidates;
    if (first === undefined || (typeof first !== "string" && blockTags.has(String(first.type)))) {
      const marker = hasTag(plainFirst, "p") ? nativeChildren(plainFirst) : candidates;
      if (marker[0] === "[" && typeof marker[1] === "string" && /^[ xX]\]$/.test(marker[1])) {
        delete root.props.checked;
        root.props.children = [marker[0] + marker[1], ...actual];
        return;
      }
    }
  }
  if (actual.length !== candidates.length) return;
  for (const [i, candidate] of candidates.entries()) {
    const node = actual[i];
    if (typeof node === "object" && typeof candidate === "object")
      restoreEmptyTasks(node, candidate, depth + 1);
  }
}

type Context = "block" | "list-item" | "inline" | "link";

const formattingTags = new Set(["em", "strong", "del"]);
const rawTag = /^<[\s\S]*>$/;

/** Use the protected parse for inline text, reusing the original code, HTML, images and authored links. */
function restoreWebLinks(
  root: NativeElement,
  shadow: NativeElement,
  web: NonNullable<ReturnType<typeof markWebLinks>>,
  depth = 1,
) {
  if (depth > markdownDepthLimit || root.type !== shadow.type) return;
  const actual = nativeChildren(root);
  const candidates = nativeChildren(shadow);
  const anchors: NativeNode[] = [];
  const collect = (nodes: NativeNode[], level: number) => {
    if (level > markdownDepthLimit) throw new Error("Markdown depth limit");
    for (const node of nodes) {
      if (typeof node === "string") {
        if (rawTag.test(node)) anchors.push(node);
      } else if (formattingTags.has(String(node.type))) collect(nativeChildren(node), level + 1);
      else anchors.push(node);
    }
  };
  collect(actual, depth);

  let index = 0;
  let changed = false;
  let valid = true;
  const nested: [NativeElement, NativeElement][] = [];
  const unmark = (text: string) => text.replace(web.tokens, (token) => web.links.get(token)?.label ?? token);
  const copy = (nodes: NativeNode[], level: number): NativeNode[] => {
    if (level > markdownDepthLimit) throw new Error("Markdown depth limit");
    return nodes.flatMap((node): NativeNode[] => {
      if (typeof node === "string" && !rawTag.test(node)) {
        const replaced: NativeNode[] = [];
        let cursor = 0;
        for (const match of node.matchAll(web.tokens)) {
          const link = web.links.get(match[0]);
          if (!link) continue;
          changed = true;
          replaced.push(node.slice(cursor, match.index), { type: "bare-a", props: link });
          cursor = match.index + match[0].length;
        }
        return cursor ? [...replaced, node.slice(cursor)] : [node];
      }
      if (typeof node === "object" && formattingTags.has(String(node.type))) {
        return [{ ...node, props: { ...node.props, children: copy(nativeChildren(node), level + 1) } }];
      }
      const anchor = anchors[index++];
      if (typeof anchor === "string" && typeof node === "string" && anchor === unmark(node)) return [anchor];
      if (typeof anchor === "object" && typeof node === "object" && anchor.type === node.type) {
        if (typeof node.props.href === "string" && anchor.props.href !== unmark(node.props.href))
          valid = false;
        if (
          blockTags.has(String(node.type)) ||
          ["li", "thead", "tbody", "tr", "th", "td"].includes(String(node.type))
        ) {
          nested.push([anchor, node]);
        }
        return [anchor];
      }
      valid = false;
      return [node];
    });
  };
  const adjusted = copy(candidates, depth);
  if (!valid || index !== anchors.length) return;
  if (changed) root.props.children = adjusted;
  for (const [original, candidate] of nested) restoreWebLinks(original, candidate, web, depth + 1);
}

/** Convert native children without letting raw HTML, code, image alt or link labels become autolinks. */
function projectChildren(
  parent: NativeElement,
  markedParent: NativeElement | undefined,
  depth: number,
  context: Context,
  count: () => void,
): MarkdownNode[] {
  if (depth > markdownDepthLimit) throw new Error("Markdown depth limit");
  const native = nativeChildren(parent);
  const marked = markedParent && nativeChildren(markedParent);
  const out: MarkdownNode[] = [];
  let destination = out;
  let pending = "";
  const append = (node: MarkdownNode) => appendNode(destination, node, count);
  const paragraph = () => {
    if (context !== "list-item" || destination !== out) return;
    destination = [];
    appendNode(out, ["p", destination], count);
  };
  const flush = () => {
    if (!pending) return;
    if (context === "inline" || context === "list-item") appendInlineLinks(pending, append);
    else append(pending);
    pending = "";
  };

  for (const [index, child] of native.entries()) {
    if (typeof child === "string") {
      paragraph();
      if (rawTag.test(child)) {
        flush();
        append(child);
      } else pending += child;
      continue;
    }
    flush();
    if (blockTags.has(String(child.type))) destination = out;
    else paragraph();
    const candidate = marked?.length === native.length ? marked[index] : undefined;
    const shadow = typeof candidate === "object" && candidate.type === child.type ? candidate : undefined;
    projectElement(child, shadow, depth, context, count, append);
  }
  flush();
  return out;
}

/** Copy one native element. All details outside the wire allowlist are discarded. */
function projectElement(
  node: NativeElement,
  marked: NativeElement | undefined,
  depth: number,
  context: Context,
  count: () => void,
  append: (node: MarkdownNode) => void,
) {
  const tag = node.type;
  const children = (scope: Context = "block") => projectChildren(node, marked, depth + 1, scope, count);
  const inline = () => children(context === "link" ? "link" : "inline");
  switch (tag) {
    case "p":
      return append([tag, inline()]);
    case "em":
    case "strong":
    case "del":
      return append([tag, inline()]);
    case "blockquote":
    case "ul":
    case "thead":
    case "tbody":
    case "tr":
      return append([tag, children()]);
    case "table": {
      const sections = children();
      if (sections.length === 1) {
        count();
        sections.push(["tbody", []]);
      }
      return append([tag, sections]);
    }
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return append(["h", Number(tag[1]) as MarkdownLevel, inline()]);
    case "ol": {
      const start = node.props.start;
      if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 0)
        throw new Error("Invalid Markdown list start");
      return append([tag, start, children()]);
    }
    case "li": {
      const checked = node.props.checked;
      if (typeof checked !== "boolean") return append([tag, null, children("list-item")]);
      if (nativeChildren(node).length === 0) {
        count();
        count();
        return append([tag, null, [["p", [checked ? "[x]" : "[ ]"]]]]);
      }
      return append([tag, checked, children("list-item")]);
    }
    case "th":
    case "td": {
      const align = node.props.align;
      const value: MarkdownAlign = align === "left" || align === "center" || align === "right" ? align : null;
      return append([tag, value, inline()]);
    }
    case "a": {
      const label = children("link");
      const raw = node.props.href;
      if (context !== "link" && typeof raw === "string") {
        const marker = angleMarker + raw;
        const rawLabel = nativeChildren(node);
        const markedLabel = marked && nativeChildren(marked);
        const angleLink =
          marked?.props.href === marker &&
          rawLabel.length === 1 &&
          rawLabel[0] === raw &&
          markedLabel?.length === 1 &&
          markedLabel[0] === marker;
        const angleEmail = angleLink && !raw.includes(":");
        const decodedHref = publicHref(angleEmail ? "mailto:" + raw : decodeDestination(raw));
        // Angle URLs keep literal entities after both address forms pass the safety and redaction checks.
        const href = decodedHref && angleLink && !angleEmail ? publicHref(raw) : decodedHref;
        if (href) return append([tag, href, label]);
      }
      for (const child of label) append(child);
      return;
    }
    case "bare-a": {
      const { href, label } = node.props;
      if (typeof label !== "string") throw new Error("Invalid Markdown link label");
      return append(typeof href === "string" ? ["a", href, [label]] : label);
    }
    case "img":
      if (typeof node.props.alt === "string") append(node.props.alt);
      return;
    case "code":
      return append([tag, nativeText(node)]);
    case "pre":
      return append([tag, nativeText(node).replace(/\n$/, "")]);
    case "html":
      return append(nativeText(node).replace(/\n$/, ""));
    case "hr":
    case "br":
      return append([tag]);
    default:
      throw new Error("Unsupported Markdown node");
  }
}

/** Bound native padded table cells before building primary or supplemental React trees. */
function parseMarkdown(source: string, options?: Bun.markdown.ReactOptions): NativeElement {
  // A table needs source for both its columns and its rows. Small inputs cannot expand past the limit.
  if (source.length ** 2 > 4 * nativeTableCellLimit && /-:?[\t ]*\||\|[\t ]*:?-/u.test(source)) {
    let cells = 0;
    const countCell = () => {
      if (++cells > nativeTableCellLimit) throw new Error("Markdown table cell limit");
      return "";
    };
    Bun.markdown.render(
      source,
      {
        th: countCell,
        td: countCell,
        text: () => "",
      },
      options,
    );
  }
  return Bun.markdown.react(source, {}, options) as NativeElement;
}

/** Project final, response-redacted source into a bounded JSON tree, or omit the tree on failure. */
export function projectMarkdown(text: string, maxBytes = 256 * 1024): MarkdownNode[] | undefined {
  if (maxBytes < 2 || Buffer.byteLength(text) > 256 * 1024) return;
  try {
    const root = parseMarkdown(text);
    if (root.type !== fragment) return undefined;
    const wide = markTableRows(text);
    if (wide) restoreTables(root, parseMarkdown(wide.source), wide.end);
    const markedText = markAngleLinks(text);
    const marked = markedText === text ? undefined : parseMarkdown(markedText);
    if (wide && marked) {
      restoreTables(marked, parseMarkdown(markAngleLinks(wide.source)), wide.end);
    }
    if (/\[[ xX]\][\t ]*(?:\r?\n|$)/.test(text)) {
      const plain = parseMarkdown(text, { tasklists: false });
      restoreEmptyTasks(root, plain);
      if (marked) restoreEmptyTasks(marked, plain);
    }
    const web = markWebLinks(text);
    if (web) {
      const restore = (original: NativeElement, source: string) => {
        const shadow = parseMarkdown(source);
        const wideShadow = markTableRows(source);
        if (wideShadow) restoreTables(shadow, parseMarkdown(wideShadow.source), wideShadow.end);
        restoreWebLinks(original, shadow, web);
      };
      restore(root, web.source);
      if (marked) restore(marked, markAngleLinks(web.source));
    }
    let count = 0;
    const nodes = projectChildren(root, marked, 1, "block", () => {
      if (++count > markdownNodeLimit) throw new Error("Markdown node limit");
    });
    return Buffer.byteLength(JSON.stringify(nodes)) <= maxBytes ? nodes : undefined;
  } catch {
    return undefined;
  }
}
