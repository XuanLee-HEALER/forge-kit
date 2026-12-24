// sh-syntax has already isolated the contents of an ANSI-C quoted literal.
export function decodeAnsiC(text: string): string {
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    e: "\x1b",
    E: "\x1b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
    "\\": "\\",
    "'": "'",
    '"': '"',
    "?": "?",
  };
  const chunks: Buffer[] = [];
  const parts =
    /[^\\]+|\\(?:([0-7]{1,3})|x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|c([\s\S])|([\s\S])?)/g;
  for (const [literal, octal, hex, short, long, control, simple] of text.matchAll(parts)) {
    if (octal || hex) chunks.push(Buffer.from([parseInt(octal || hex, octal ? 8 : 16)]));
    else if (control)
      chunks.push(Buffer.from([control === "?" ? 127 : control.toUpperCase().charCodeAt(0) & 31]));
    else if (short || long) {
      const point = parseInt(short || long, 16);
      chunks.push(Buffer.from(point <= 0x10ffff ? String.fromCodePoint(point) : literal));
    } else chunks.push(Buffer.from(escapes[simple] ?? literal));
  }
  const bytes = Buffer.concat(chunks);
  const nul = bytes.indexOf(0);
  return bytes.toString("utf8", 0, nul < 0 ? bytes.length : nul);
}
