import { sha256Hex } from "../../shared/hash";

export const maxFingerprintBytes = 4 * 1024 * 1024;
const maxFeatures = 4096;
const sha256 = /^[0-9a-f]{64}$/;

export interface FailureFingerprint {
  version: 1;
  features: string[];
}

export function validFailureFingerprint(value: unknown): value is FailureFingerprint {
  if (!value || typeof value !== "object") return false;
  const { version, features } = value as Partial<FailureFingerprint>;
  return (
    version === 1 &&
    Array.isArray(features) &&
    features.length > 0 &&
    features.length <= maxFeatures &&
    features.every(
      (item, index) =>
        typeof item === "string" && sha256.test(item) && (index === 0 || features[index - 1] < item),
    )
  );
}

export function failureSubset(current: unknown, approved: unknown): boolean {
  if (!validFailureFingerprint(current) || !validFailureFingerprint(approved)) return false;
  const allowed = new Set(approved.features);
  return current.features.every((feature) => allowed.has(feature));
}

function truncatedOutput(line: string) {
  const decoration = /[\[\](){}<>.=\s…-]/;
  let start = 0;
  let end = line.length;
  while (start < end && decoration.test(line[start])) start++;
  while (end > start && decoration.test(line[end - 1])) end--;
  const marker = line.slice(start, end);
  return /^(?:(?:(?:captured )?(?:output|logs?|stdout|stderr)\s+(?:(?:is|was)\s+)?)?(?:truncated|omitted)(?:\s*(?:[:;(]|\bafter\b|\bat\b)\s*.*)?|(?:\d+\s+(?:(?:more|additional)\s+)?)?(?:lines?|bytes?|characters?)\s+(?:were\s+)?(?:omitted|truncated|elided))$/i.test(
    marker,
  );
}

// Match whole marker lines and decorated markers embedded in an identifier.
function unreliableIdentifier(identifier: string): boolean {
  return (
    identifier.includes("***") ||
    identifier.includes("[redacted PEM]") ||
    identifier.split(/\r?\n/).some(truncatedOutput) ||
    [...identifier.matchAll(/\[[^\[\]\r\n]*\]|<[^<>\r\n]*>|(?:\.{3}|…)[^\r\n]*?(?:\.{3}|…|$)/g)].some(
      ([marker]) => truncatedOutput(marker),
    )
  );
}

/**
 * Decode bounded version-1 parser output and return sorted, deduplicated hashes of reliable
 * failure identifiers. Return undefined for invalid, empty or oversized input.
 */
export function extractFailureFingerprint(bytes: Uint8Array): FailureFingerprint | undefined {
  if (bytes.length === 0 || bytes.length > maxFingerprintBytes) return;
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
  const { version, failures } = payload as { version?: unknown; failures?: unknown };
  if (version !== 1 || !Array.isArray(failures) || failures.length === 0) return;
  const features = new Set<string>();
  for (const failure of failures) {
    if (typeof failure !== "string") return;
    const identifier = failure.trim();
    if (!identifier || !identifier.isWellFormed() || unreliableIdentifier(identifier)) return;
    features.add(sha256Hex(identifier));
    if (features.size > maxFeatures) return;
  }
  return { version: 1, features: [...features].sort() };
}
