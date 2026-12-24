/** Fit visible UTF-8 text into the given byte budget without splitting a character. */
export function trimUtf8(text: string, bytes: number): string {
  if (bytes <= 0) return "";
  const encoded = Buffer.from(text);
  if (encoded.length <= bytes) return text;
  let end = bytes;
  while ((encoded[end] & 0xc0) === 0x80) end--;
  return encoded.toString("utf8", 0, end);
}
