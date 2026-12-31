import { InteractionPre, InteractionRegion } from "../interaction-state";
import type { ReactNode } from "react";
import { useMemo } from "react";
import {
  markdownDepthLimit,
  type MarkdownNode,
  markdownNodeLimit,
  safeHref,
} from "../../../src/ui/markdown/nodes";

const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const blocks = new Set(["p", "h", "blockquote", "ul", "ol", "hr", "pre", "table"]);
const inline = new Set(["em", "strong", "del", "br", "code", "a"]);
type Scope = "block" | "inline" | "link" | "li" | "tr" | "th" | "td";

/** Validate the whole response tree before creating any VNodes. */
function validMarkdown(value: unknown): value is MarkdownNode[] {
  let count = 0;
  function children(nodes: unknown, scope: Scope, depth: number, cells?: "th" | "td"): boolean {
    return (
      Array.isArray(nodes) &&
      depth <= markdownDepthLimit &&
      nodes.every((node) => ++count <= markdownNodeLimit && validNode(node, scope, depth, cells))
    );
  }
  function validNode(node: unknown, scope: Scope, depth: number, cells?: "th" | "td"): boolean {
    if (typeof node === "string") return scope === "block" || scope === "inline" || scope === "link";
    if (!Array.isArray(node) || typeof node[0] !== "string") return false;
    const [tag, value, content] = node;
    const next = depth + 1;
    if (
      (scope === "block" && !blocks.has(tag)) ||
      ((scope === "inline" || scope === "link") && (!inline.has(tag) || (scope === "link" && tag === "a"))) ||
      (scope !== "block" && scope !== "inline" && scope !== "link" && tag !== scope)
    )
      return false;

    switch (tag) {
      case "p":
        return node.length === 2 && children(value, "inline", next);
      case "em":
      case "strong":
      case "del":
        return node.length === 2 && children(value, scope === "link" ? "link" : "inline", next);
      case "blockquote":
        return node.length === 2 && children(value, "block", next);
      case "ul":
        return node.length === 2 && children(value, "li", next) && value.length > 0;
      case "table": {
        if (node.length !== 2 || !Array.isArray(value) || value.length !== 2 || next > markdownDepthLimit)
          return false;
        const [head, body] = value;
        return (
          Array.isArray(head) &&
          head.length === 2 &&
          head[0] === "thead" &&
          Array.isArray(head[1]) &&
          head[1].length === 1 &&
          Array.isArray(body) &&
          body.length === 2 &&
          body[0] === "tbody" &&
          (count += 2) <= markdownNodeLimit &&
          children(head[1], "tr", next + 1, "th") &&
          children(body[1], "tr", next + 1, "td")
        );
      }
      case "tr":
        return node.length === 2 && cells !== undefined && children(value, cells, next);
      case "h":
        return (
          node.length === 3 &&
          Number.isInteger(value) &&
          value >= 1 &&
          value <= 6 &&
          children(content, "inline", next)
        );
      case "ol":
        return (
          node.length === 3 &&
          Number.isSafeInteger(value) &&
          value >= 0 &&
          children(content, "li", next) &&
          content.length > 0
        );
      case "li":
        return (
          node.length === 3 &&
          (value === null || typeof value === "boolean") &&
          children(content, "block", next)
        );
      case "th":
      case "td":
        return (
          node.length === 3 &&
          (value === null || value === "left" || value === "center" || value === "right") &&
          children(content, "inline", next)
        );
      case "a":
        return (
          node.length === 3 &&
          typeof value === "string" &&
          safeHref(value) !== undefined &&
          children(content, "link", next)
        );
      case "pre":
      case "code":
        return node.length === 2 && typeof value === "string";
      case "hr":
      case "br":
        return node.length === 1;
      default:
        return false;
    }
  }
  return children(value, "block", 1);
}

function renderChildren(nodes: MarkdownNode[], identity: string): ReactNode {
  const occurrences = new Map<string, number>();
  return nodes.map((node, index) => {
    if (typeof node !== "string" && (node[0] === "pre" || node[0] === "table")) {
      // Fingerprint the block without retaining evidence text in interaction state.
      const encoded = JSON.stringify(node);
      let hash = 2166136261;
      for (let offset = 0; offset < encoded.length; offset++)
        hash = Math.imul(hash ^ encoded.charCodeAt(offset), 16777619);
      const fingerprint = `${node[0]}:${encoded.length}:${hash >>> 0}`;
      const occurrence = occurrences.get(fingerprint) ?? 0;
      occurrences.set(fingerprint, occurrence + 1);
      return renderNode(node, `${fingerprint}:${occurrence}`, identity);
    }
    return renderNode(node, index, identity);
  });
}

/** Render validated nodes with fixed elements, interaction attributes and scroll regions. */
function renderNode(node: MarkdownNode, key: number | string, parent: string): ReactNode {
  if (typeof node === "string") return node;
  const identity = `${parent}/${key}:${node[0]}`;
  switch (node[0]) {
    case "p":
      return <p key={key}>{renderChildren(node[1], identity)}</p>;
    case "em":
      return <em key={key}>{renderChildren(node[1], identity)}</em>;
    case "strong":
      return <strong key={key}>{renderChildren(node[1], identity)}</strong>;
    case "del":
      return <del key={key}>{renderChildren(node[1], identity)}</del>;
    case "blockquote":
      return <blockquote key={key}>{renderChildren(node[1], identity)}</blockquote>;
    case "ul":
      return <ul key={key}>{renderChildren(node[1], identity)}</ul>;
    case "thead":
      return <thead key={key}>{renderChildren(node[1], identity)}</thead>;
    case "tbody":
      return <tbody key={key}>{renderChildren(node[1], identity)}</tbody>;
    case "tr":
      return <tr key={key}>{renderChildren(node[1], identity)}</tr>;
    case "table":
      return (
        <InteractionRegion
          key={key}
          stateKey={identity}
          className="markdown-table-scroll"
          tabIndex={0}
          role="region"
          aria-label="Markdown 表格"
        >
          <table>{renderChildren(node[1], identity)}</table>
        </InteractionRegion>
      );
    case "h": {
      const Heading = headings[node[1] - 1];
      return <Heading key={key}>{renderChildren(node[2], identity)}</Heading>;
    }
    case "ol":
      return (
        <ol key={key} start={node[1]}>
          {renderChildren(node[2], identity)}
        </ol>
      );
    case "li":
      return (
        <li key={key} className={node[1] !== null ? "markdown-task" : undefined}>
          {node[1] !== null && <input type="checkbox" checked={node[1]} disabled />}
          {renderChildren(node[2], identity)}
        </li>
      );
    case "th":
      return (
        <th key={key} scope="col" style={{ textAlign: node[1] ?? undefined }}>
          {renderChildren(node[2], identity)}
        </th>
      );
    case "td":
      return (
        <td key={key} style={{ textAlign: node[1] ?? undefined }}>
          {renderChildren(node[2], identity)}
        </td>
      );
    case "a":
      return (
        <a key={key} href={safeHref(node[1])} target="_blank" rel="noopener noreferrer">
          {renderChildren(node[2], identity)}
        </a>
      );
    case "code":
      return <code key={key}>{node[1]}</code>;
    case "pre":
      return (
        <InteractionPre key={key} stateKey={identity} tabIndex={0} role="region" aria-label="代码块">
          <code>{node[1]}</code>
        </InteractionPre>
      );
    case "hr":
      return <hr key={key} />;
    case "br":
      return <br key={key} />;
  }
}

/** Display trusted projections as VNodes, with the same source as the fallback for missing or invalid data. */
export function MarkdownView({
  text,
  evidenceKey = "markdown",
  markdown,
  mode = "rendered",
}: {
  text: string;
  evidenceKey?: string;
  markdown?: unknown;
  mode?: "rendered" | "source";
}) {
  const content = useMemo(
    () => (mode === "rendered" && validMarkdown(markdown) ? renderChildren(markdown, evidenceKey) : text),
    [evidenceKey, markdown, mode, text],
  );
  return mode === "source" ? (
    <InteractionPre stateKey={`${evidenceKey}/source`} className="data-block">
      {text}
    </InteractionPre>
  ) : (
    <div className="markdown-view">{content}</div>
  );
}
