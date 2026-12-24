import { defaultParserInputMb } from "../../workbench/verification-defaults";
export { defaultParserInputMb } from "../../workbench/verification-defaults";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import type { VerificationLaunch } from "../execution/verification-launch";
import { failureParserSource } from "../execution/embedded-scripts";
import {
  extractFailureFingerprint,
  maxFingerprintBytes,
} from "../../verification-contracts/verification-fingerprint";

export const failureParserTimeoutMs = 5_000;

/** Convert a decoded parser input budget from MiB to its exact byte limit. */
export function parserInputBytes(mib: number) {
  return mib * 1_048_576;
}

export interface FailureParser {
  argv: string[];
  cwd: string;
  launch?: VerificationLaunch;
  resolverPath?: string;
}

/** Fingerprint complete redacted stage output within the raw input and JSON protocol limits. */
export function fingerprintVerificationFailure(
  bytes: Buffer,
  checkout: string,
  bindParser: () => FailureParser | undefined,
  maxInputBytes = parserInputBytes(defaultParserInputMb),
) {
  if (bytes.length > maxInputBytes) return;
  try {
    const parser = bindParser();
    if (!parser) return extractFailureFingerprint(bytes);
    const result = spawnSync(process.execPath, ["-e", failureParserSource()], {
      cwd: dirname(process.execPath),
      env: {
        FORGE_PARSER_JOB: JSON.stringify({
          parser,
          checkout,
          maxBytes: maxFingerprintBytes,
          timeoutMs: failureParserTimeoutMs,
        }),
      },
      input: bytes,
      stdio: ["pipe", "pipe", "ignore"],
      maxBuffer: maxFingerprintBytes,
      timeout: failureParserTimeoutMs + 1_000,
      killSignal: "SIGKILL",
    });
    // Only the runner can publish output, after an untruncated successful exit.
    if (!result.error && result.status === 0 && !result.signal)
      return extractFailureFingerprint(result.stdout);
  } catch {
    return;
  }
}
