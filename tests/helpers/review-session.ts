import { createHash } from "node:crypto";

/** Keep synthetic review sessions distinct and reproducible across receipts and rollouts. */
export function reviewSession(label: string): string {
  const hash = createHash("sha256").update(label).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}
