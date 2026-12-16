export const markdownDepthLimit = 64;
export const markdownNodeLimit = 16_384;

export type MarkdownContainer =
  | "p"
  | "em"
  | "strong"
  | "del"
  | "blockquote"
  | "ul"
  | "table"
  | "thead"
  | "tbody"
  | "tr";
export type MarkdownAlign = "left" | "center" | "right" | null;
export type MarkdownLevel = 1 | 2 | 3 | 4 | 5 | 6;

export type MarkdownNode =
  | string
  | [MarkdownContainer, MarkdownNode[]]
  | ["h", MarkdownLevel, MarkdownNode[]]
  | ["ol", number, MarkdownNode[]]
  | ["li", boolean | null, MarkdownNode[]]
  | ["th" | "td", MarkdownAlign, MarkdownNode[]]
  | ["a", string, MarkdownNode[]]
  | ["code" | "pre", string]
  | ["hr" | "br"];

/** Accept only decoded fragment, web and mail addresses and normalize absolute URLs. */
export function safeHref(url: string): string | undefined {
  if (/[\p{Cc}\p{Cf}\s]/u.test(url) || url.includes("\\")) return undefined;
  if (url.startsWith("#")) return url;
  if (!/^(https?:\/\/|mailto:)/i.test(url)) return undefined;
  try {
    return new URL(url).href;
  } catch {
    return undefined;
  }
}
