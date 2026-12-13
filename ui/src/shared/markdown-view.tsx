import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { ComponentChildren } from "preact";
import { useMemo } from "preact/hooks";

type RootContent = ReturnType<typeof fromMarkdown>["children"][number];

const extensions = [gfm()];
const mdastExtensions = [gfmFromMarkdown()];
const headings = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;
const invisibleOrWhitespace = /[\p{Cc}\p{Cf}\s]/u;

/** Allow only explicit web, mail and fragment links from the decoded Markdown AST. */
function safeHref(url: string): string | undefined {
  if (invisibleOrWhitespace.test(url) || url.includes("\\")) return undefined;
  if (url.startsWith("#")) return url;
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return undefined;
  try {
    return new URL(url).href;
  } catch {
    return undefined;
  }
}

function renderChildren(nodes: RootContent[], links: ReadonlyMap<string, string>): ComponentChildren {
  return nodes.map((node, index) => renderNode(node, index, links));
}

function renderNode(node: RootContent, key: number, links: ReadonlyMap<string, string>): ComponentChildren {
  switch (node.type) {
    case "text":
    case "html":
      return node.value;
    case "heading": {
      const Heading = headings[node.depth - 1];
      return <Heading key={key}>{renderChildren(node.children, links)}</Heading>;
    }
    case "paragraph":
      return <p key={key}>{renderChildren(node.children, links)}</p>;
    case "emphasis":
      return <em key={key}>{renderChildren(node.children, links)}</em>;
    case "strong":
      return <strong key={key}>{renderChildren(node.children, links)}</strong>;
    case "delete":
      return <del key={key}>{renderChildren(node.children, links)}</del>;
    case "blockquote":
      return <blockquote key={key}>{renderChildren(node.children, links)}</blockquote>;
    case "thematicBreak":
      return <hr key={key} />;
    case "break":
      return <br key={key} />;
    case "inlineCode":
      return <code key={key}>{node.value}</code>;
    case "code":
      return (
        <pre key={key} tabIndex={0} role="region" aria-label="代码块">
          <code>{node.value}</code>
        </pre>
      );
    case "list": {
      const List = node.ordered ? "ol" : "ul";
      return (
        <List key={key} start={node.ordered ? (node.start ?? undefined) : undefined}>
          {renderChildren(node.children, links)}
        </List>
      );
    }
    case "listItem":
      return (
        <li key={key} class={node.checked != null ? "markdown-task" : undefined}>
          {node.checked != null && <input type="checkbox" checked={node.checked} disabled />}
          {renderChildren(node.children, links)}
        </li>
      );
    case "table": {
      const [header, ...rows] = node.children;
      if (!header) return null;
      return (
        <div key={key} class="markdown-table-scroll" tabIndex={0} role="region" aria-label="Markdown 表格">
          <table>
            <thead>
              <tr>
                {header.children.map((cell, i) => (
                  <th key={i} scope="col" style={{ textAlign: node.align?.[i] ?? undefined }}>
                    {renderChildren(cell.children, links)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  {row.children.map((cell, j) => (
                    <td key={j} style={{ textAlign: node.align?.[j] ?? undefined }}>
                      {renderChildren(cell.children, links)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }
    case "link":
    case "linkReference": {
      const url = node.type === "link" ? node.url : links.get(node.identifier);
      const href = url === undefined ? undefined : safeHref(url);
      const label = renderChildren(node.children, links);
      return href ? (
        <a key={key} href={href} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      ) : (
        label
      );
    }
    case "image":
    case "imageReference":
      return node.alt;
    default:
      return null;
  }
}

/** Render redacted Markdown with text nodes and an explicit element allowlist, or show the same source. */
export function MarkdownView({ text, mode = "rendered" }: { text: string; mode?: "rendered" | "source" }) {
  const content = useMemo(() => {
    if (mode === "source") return null;
    const tree = fromMarkdown(text, { extensions, mdastExtensions });
    const links = new Map<string, string>();
    for (const node of tree.children) {
      if (node.type === "definition" && !links.has(node.identifier)) links.set(node.identifier, node.url);
    }
    return renderChildren(tree.children, links);
  }, [text, mode]);

  return mode === "source" ? (
    <pre class="data-block">{text}</pre>
  ) : (
    <div class="markdown-view">{content}</div>
  );
}
