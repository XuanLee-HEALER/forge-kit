import { createHash } from "node:crypto";
import { lstatSync, readSync, realpathSync } from "node:fs";
import { withBoundRegularFile } from "./fs-safe";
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

/** Follow file links and stream a regular-file digest within an inclusive raw-byte limit. */
export function sha256BoundedFile(path: string, maxBytes: number): string | null {
  try {
    const file = realpathSync(path);
    const before = lstatSync(file);
    if (!before.isFile()) return null;
    return withBoundRegularFile(file, before, (fd, opened) => {
      if (opened.size > maxBytes) return "over_limit";
      const hash = createSha256();
      const chunk = Buffer.allocUnsafe(64 * 1024);
      let offset = 0;
      while (true) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, maxBytes - offset + 1), offset);
        if (count === 0) return hash.digest("hex");
        offset += count;
        if (offset > maxBytes) return "over_limit";
        hash.update(chunk.subarray(0, count));
      }
    });
  } catch {
    return null;
  }
}
