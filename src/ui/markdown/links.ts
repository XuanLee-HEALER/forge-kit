import { redactUiText } from "../response-redaction";
import { type MarkdownNode, safeHref } from "./nodes";

const entityOrEscape = /\\([!-\/:-@\[-`{-~])|&(?:#[xX][\da-fA-F]{1,6}|#\d{1,7}|[A-Za-z][\dA-Za-z]{1,31});/g;
const angleEmail =
  /<([a-z\d.!#$%&'*+/=?^_`{|}~-]+@[a-z\d](?:[a-z\d-]*[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]*[a-z\d])?)*)>/gi;
export const emailMarker = "forgemarkdownautolink-";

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
  while (end > 0 && "!\"&'),.:;<>?]}".includes(url[end - 1])) end--;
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

/** Match link literals within native inline text only. Other native node types keep their own semantics. */
export function appendInlineLinks(text: string, append: (node: MarkdownNode) => void) {
  const literals =
    /(?<![\da-z])(?<web>https?:\/\/|www(?=\.))(?<domain>[\w-]*\.[\w.-]*)(?<suffix>[^\s<>]*)|(?<![\w+.@-])(?<protocol>mailto:|xmpp:)?(?<mail>[\w+.-]+@[\w-]+(?:\.[\w-]+)+)/gi;
  let cursor = 0;
  for (const match of text.matchAll(literals)) {
    const groups = match.groups!;
    let label = match[0];
    let destination: string;
    if (groups.web) {
      if (match.index > 0 && !/[\p{P}\s]/u.test(text[match.index - 1])) continue;
      label = label.slice(0, urlEnd(label));
      const www = groups.web.length === 3;
      const domain = (www ? "www" + groups.domain : groups.domain).replace(/\.+$/, "");
      const parts = domain.split(".");
      if (
        /^\p{P}/u.test(domain) ||
        parts.length < 2 ||
        parts.slice(-2).some((part) => !/[\da-z]/i.test(part) || part.includes("_"))
      )
        continue;
      destination = www ? "http://" + label : label;
    } else {
      if (/[\d_-]$/.test(groups.mail) || groups.protocol?.toLowerCase() === "xmpp:") continue;
      destination = "mailto:" + groups.mail;
    }
    const href = publicHref(destination);
    if (!href) continue;
    append(text.slice(cursor, match.index));
    append(["a", href, [label]]);
    cursor = match.index + label.length;
  }
  append(text.slice(cursor));
}
