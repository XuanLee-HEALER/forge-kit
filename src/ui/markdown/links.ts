import { redactUiText } from "../../instance-registry/response-redaction";
import { type MarkdownNode, safeHref } from "./nodes";

const entityOrEscape = /\\([!-\/:-@\[-`{-~])|&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z][\dA-Za-z]{1,31});/g;
const angleEmail =
  /<([a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)>/gi;
const angleUrlWithEntity = /<((?:https?:\/\/|mailto:)[^<>&\s]*&[^<>\s]*)>/gi;
export const angleMarker = "forgemarkdownautolink-";
const webPrefix = /(?<web>(?<![a-z])https?:\/\/|(?<![^\p{P}\p{S}\s])www(?=\.))/iu;
const webHost = /(?<domain>[\p{L}\p{M}\p{N}_.-]+)/u;
// Leave a closing bracket to Markdown when it can introduce a link destination or reference.
const webLiteral = new RegExp(
  webPrefix.source + webHost.source + /(?:[^\s<\]`|]|\](?![(\[]))*/.source,
  "giu",
);
const inlineLiterals = new RegExp(
  webPrefix.source +
    webHost.source +
    /(?:[^\s<\]]|\](?![(\[]))*/.source +
    /|(?<![\w+.@-])(?<protocol>mailto:|xmpp:)?(?<mail>[\w+.-]+@[\w-]+(?:\.[\w-]+)+)/.source,
  "giu",
);
const interpretedUrlText = /[_*~]|&[\w#]+;/;

/** Mark angle candidates for a native parse that can distinguish autolinks from authored destinations. */
export function markAngleLinks(text: string): string {
  const marked = "<" + angleMarker + "$1>";
  return text.replace(angleEmail, marked).replace(angleUrlWithEntity, marked);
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
  while (end > 0 && "!\"')*,.:;?]_~".includes(url[end - 1])) end--;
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
function webLink(raw: string, web: string, domain: string) {
  const www = web.length === 3;
  let label = raw.slice(0, urlEnd(raw));
  const terminalEntity = /&[a-z]+$/i.exec(label);
  if (terminalEntity && raw[label.length] === ";") {
    label = label.slice(0, urlEnd(label.slice(0, terminalEntity.index)));
  }
  const host = label.slice(www ? 0 : web.length, web.length + domain.length);
  const parts = host.split(".");
  if (!host || /^[\p{P}\p{S}]/u.test(host) || parts.slice(-2).some((part) => part.includes("_"))) return;
  return { label, href: publicHref(www ? "http://" + label : label) };
}

/** Protect URL delimiters and entities before Bun interprets inline Markdown. */
export function markWebLinks(text: string) {
  if (!/[_*~&]/.test(text) || !/https?:\/\/|www\./i.test(text)) return;
  const links = new Map<string, { label: string; href?: string }>();
  const markers = new Map<string, string>();
  const prefix = `\uE000${crypto.randomUUID()}\uE000`;
  const source = text.replace(webLiteral, (value, web: string, domain: string, index: number) => {
    if (text[index - 1] === "<") return value;
    const pathStart = web.length + domain.length;
    if (!interpretedUrlText.test(value.slice(pathStart))) return value;
    const link = webLink(value, web, domain);
    if (!link || !interpretedUrlText.test(link.label.slice(pathStart))) return value;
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
  let cursor = 0;
  let bracketCursor = 0;
  let bracketDepth = 0;
  for (const match of text.matchAll(inlineLiterals)) {
    const groups = match.groups!;
    let labelStart = match.index;
    let label = match[0];
    let href: string | undefined;
    if (groups.web) {
      const link = webLink(match[0], groups.web, groups.domain);
      if (!link) continue;
      ({ label, href } = link);
    } else {
      if (/[\d_-]$/.test(groups.mail) || groups.protocol?.toLowerCase() === "xmpp:") continue;
      if (groups.protocol) {
        // GFM includes the protocol in the email label within open square brackets.
        for (; bracketCursor < match.index; bracketCursor++) {
          const character = text[bracketCursor];
          if (character === "[") bracketDepth++;
          if (character === "]" && bracketDepth > 0) bracketDepth--;
        }
        if (bracketDepth === 0) {
          labelStart += groups.protocol.length;
          label = groups.mail;
        }
      }
      href = publicHref("mailto:" + groups.mail);
    }
    if (!href) continue;
    append(text.slice(cursor, labelStart));
    append(["a", href, [label]]);
    cursor = labelStart + label.length;
  }
  append(text.slice(cursor));
}
