import { redactSecrets } from "../../shared/redact";

/** Fit visible UTF-8 text into the given byte budget without splitting a character. */
export function trimUtf8(text: string, bytes: number): string {
  if (bytes <= 0) return "";
  const encoded = Buffer.from(text);
  if (encoded.length <= bytes) return text;
  let end = bytes;
  while ((encoded[end] & 0xc0) === 0x80) end--;
  return encoded.toString("utf8", 0, end);
}

/** Redact and normalize one projected field before limiting its size. */
export function memoryText(value: unknown, bytes = 320): string | null {
  if (typeof value !== "string") return null;
  const text = redactSecrets(value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, ""))
    .replace(/[\s\u202A-\u202E\u2066-\u2069]+/gu, " ")
    .trim();
  return Buffer.byteLength(text) > bytes ? trimUtf8(text, bytes - 3) + "…" : text;
}
