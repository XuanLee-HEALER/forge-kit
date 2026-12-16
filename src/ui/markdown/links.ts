import { redactUiText } from "../response-redaction";
import { type MarkdownNode, safeHref } from "./nodes";

const entityOrEscape = /\\([!-\/:-@\[-`{-~])|&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z][\dA-Za-z]{1,31});/g;
const angleEmail =
  /<([a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)>/gi;
export const emailMarker = "forgemarkdownautolink-";
const webLiteral = /(?<![\da-z])(?<web>https?:\/\/|www(?=\.))(?<domain>[\w.-]+)[^\s<>\]`|]*/gi;

/** Mark possible angle emails for a second native parse. Only links whose href AND label change were angle autolinks. */
export function markAngleEmails(text: string): string {
  return text.replace(angleEmail, "<" + emailMarker + "$1>");
}

/** Decode each destination token once. Bun receives only individual entities, never a URL as Markdown. */
export function decodeDestination(value: string): string {
  return value.replace(
    entityOrEscape,
    (token, escaped: string | undefined) => escaped ?? Bun.markdown.render(token, { text: (text) => text }),
  );
}

/** Reject decoded and canonical addresses that would require response redaction. */
export function publicHref(value: string): string | undefined {
  const href = safeHref(value);
  return href && redactUiText(value) === value && (value === href || redactUiText(href) === href)
    ? href
    : undefined;
}

/** Trim terminal GFM punctuation while retaining balanced parentheses in URLs. */
function urlEnd(url: string): number {
  let end = url.length;
  while (end > 0 && "!\"&')*,.:;<>?]}_~".includes(url[end - 1])) end--;
  if (end === url.length) return end;
  let balance = 0;
  for (let i = 0; i < end; i++) {
    if (url[i] === "(") balance++;
    if (url[i] === ")") balance--;
  }
  for (let i = end; i < url.length && balance > 0; i++) {
    if (url[i] === ")") {
      end = i + 1;
      balance--;
    }
  }
  return end;
}

/** Find a GFM web literal and keep its raw label, including entities inside its URL. */
function webLink(text: string, index: number, raw: string, web: string, domain: string) {
  if (index > 0 && !/[\p{P}\s|]/u.test(text[index - 1])) return;
  const www = web.length === 3;
  const host = www ? "www" + domain : domain;
  const parts = host.replace(/\.+$/, "").split(".");
  if (/^\p{P}/u.test(host) || parts.slice(-2).some((part) => !/[\da-z]/i.test(part) || part.includes("_")))
    return;
  let label = raw.slice(0, urlEnd(raw));
  const terminalEntity = /&[a-z\d]+$/i.exec(label);
  if (terminalEntity && raw[label.length] === ";") {
    label = label.slice(0, urlEnd(label.slice(0, terminalEntity.index)));
  }
  return { label, href: publicHref(www ? "http://" + label : label) };
}

/** Protect URL delimiters and entities before Bun interprets inline Markdown. */
export function markWebLinks(text: string) {
  if (!/(?:https?:\/\/|www\.)[^\s<>]*[_*~&]/i.test(text)) return;
  const links = new Map<string, { label: string; href?: string }>();
  const markers = new Map<string, string>();
  const prefix = `\uE000${crypto.randomUUID()}\uE000`;
  const source = text.replace(webLiteral, (value, web: string, domain: string, index: number) => {
    if (text[index - 1] === "<") return value;
    const link = webLink(text, index, value, web, domain);
    if (!link || !/(?:[_*~]|&[\w#]+;)/.test(link.label.slice(web.length + domain.length))) return value;
    let token = markers.get(link.label);
    if (!token) {
      token = prefix + links.size + "\uE001";
      markers.set(link.label, token);
      links.set(token, link);
    }
    return token + value.slice(link.label.length);
  });
  return links.size ? { source, links, tokens: new RegExp(`${prefix}\\d+\uE001`, "g") } : undefined;
}

/** Match link literals within native inline text only. Other native node types keep their own semantics. */
export function appendInlineLinks(text: string, append: (node: MarkdownNode) => void) {
  const literals =
    /(?<![\da-z])(?<web>https?:\/\/|www(?=\.))(?<domain>[\w.-]+)(?<suffix>[^\s<>]*)|(?<![\w+.@-])(?<protocol>mailto:|xmpp:)?(?<mail>[\w+.-]+@[\w-]+(?:\.[\w-]+)+)/gi;
  let cursor = 0;
  for (const match of text.matchAll(literals)) {
    const groups = match.groups!;
    let label = match[0];
    let href: string | undefined;
    if (groups.web) {
      const link = webLink(text, match.index, match[0], groups.web, groups.domain);
      if (!link) continue;
      ({ label, href } = link);
    } else {
      if (/[\d_-]$/.test(groups.mail) || groups.protocol?.toLowerCase() === "xmpp:") continue;
      href = publicHref("mailto:" + groups.mail);
    }
    if (!href) continue;
    append(text.slice(cursor, match.index));
    append(["a", href, [label]]);
    cursor = match.index + label.length;
  }
  append(text.slice(cursor));
}
