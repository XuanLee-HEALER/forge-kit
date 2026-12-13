import { createHash } from "node:crypto";
import { readFileSync, statSync } from "./read-observer";

/** Start an independent SHA-256 digest for ordered chunks or framed inputs. */
export function createSha256() {
  return createHash("sha256");
}

/** Digest UTF-8 text or the supplied bytes as lowercase hexadecimal. */
export function sha256Hex(input: string | Uint8Array): string {
  return createSha256().update(input).digest("hex");
}

/** Follow file links and hash a regular file, returning null if it cannot be read. */
export function sha256File(path: string): string | null {
  try {
    return statSync(path).isFile() ? sha256Hex(readFileSync(path)) : null;
  } catch {
    return null;
  }
}
