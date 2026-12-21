import type { Stats } from "node:fs";
import { createSha256 } from "../../shared/hash";

export const rolloutPrefixesFile = "refresh-prefixes";
export const rolloutPrefixesMaxBytes = 256 * 1024;
const captureLimit = 2048;

export type RolloutPrefix = [file: string, bytes: number, hash: string, newline: boolean];

/** Decode bounded, path-free witnesses. Missing or invalid witnesses cannot authorize refresh. */
export function readRolloutPrefixes(content: string): RolloutPrefix[] | null {
  const value: unknown = JSON.parse(content);
  if (!Array.isArray(value) || !value.length || value.length > captureLimit) return null;
  const ids = new Set<string>();
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 4) return null;
    const [file, bytes, hash, newline] = entry;
    if (
      typeof file !== "string" ||
      !/^\d+:\d+$/.test(file) ||
      ids.has(file) ||
      typeof bytes !== "number" ||
      !Number.isSafeInteger(bytes) ||
      bytes <= 0 ||
      typeof hash !== "string" ||
      !/^[a-f0-9]{64}$/.test(hash) ||
      typeof newline !== "boolean"
    )
      return null;
    ids.add(file);
  }
  return value as RolloutPrefix[];
}

/** Witness the exact bytes parsed from each participating rollout. */
export function trackRolloutPrefixes() {
  const found = new Map<string, RolloutPrefix>();
  let valid = true;
  return {
    file(stat: Stats) {
      if (!valid) return;
      const file = `${stat.dev}:${stat.ino}`;
      const digest = createSha256();
      let bytes = 0;
      let last: number | undefined;
      return {
        update(chunk: Buffer) {
          digest.update(chunk);
          bytes += chunk.length;
          last = chunk.at(-1);
        },
        finish() {
          const newline = last === 10;
          const hash = digest.digest("hex");
          const earlier = found.get(file);
          if (!bytes || (earlier && (earlier[1] !== bytes || earlier[2] !== hash))) {
            valid = false;
          } else if (!earlier && found.size < captureLimit) {
            found.set(file, [file, bytes, hash, newline]);
          } else if (!earlier) {
            valid = false;
          }
        },
      };
    },
    unreadable() {
      valid = false;
    },
    recorded() {
      return valid && found.size ? [...found.values()] : undefined;
    },
  };
}

/** Confirm that the full rebuild actually consumed every previously witnessed file and prefix. */
export function verifyRolloutPrefixes(prefixes: RolloutPrefix[]) {
  const expected = new Map(prefixes.map(([file, bytes, hash, newline]) => [file, { bytes, hash, newline }]));
  let valid = true;
  return {
    file(stat: Stats) {
      const file = `${stat.dev}:${stat.ino}`;
      const prefix = expected.get(file);
      if (!prefix) return;
      const digest = createSha256();
      let remaining = prefix.bytes;
      let needSeparator = !prefix.newline;
      return {
        update(chunk: Buffer) {
          const length = Math.min(chunk.length, remaining);
          if (length) digest.update(chunk.subarray(0, length));
          remaining -= length;
          // The same byte prefix must still parse as the same last record.
          if (needSeparator && length < chunk.length) {
            if (chunk[length] !== 10) valid = false;
            needSeparator = false;
          }
        },
        finish() {
          if (remaining || digest.digest("hex") !== prefix.hash) valid = false;
          else expected.delete(file);
        },
      };
    },
    unreadable() {
      valid = false;
    },
    preserved() {
      return valid && expected.size === 0;
    },
  };
}

export type RolloutPrefixObserver = Pick<ReturnType<typeof trackRolloutPrefixes>, "file" | "unreadable">;
