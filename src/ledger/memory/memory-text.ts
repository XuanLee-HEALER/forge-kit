import { redactSecrets } from "../../shared/redact";

import { trimUtf8 } from "../base/text";
export { trimUtf8 } from "../base/text";

/** Redact and normalize one projected field before limiting its size. */
export function memoryText(value: unknown, bytes = 320): string | null {
  if (typeof value !== "string") return null;
  const text = redactSecrets(value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ""))
    .replace(/[\s\u202A-\u202E\u2066-\u2069]+/gu, " ")
    .trim();
  return Buffer.byteLength(text) > bytes ? trimUtf8(text, bytes - 3) + "…" : text;
}
