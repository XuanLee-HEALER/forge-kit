import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import type { VerificationLaunch } from "../execution/verification-launch";
import { failureParserSource } from "../execution/embedded-scripts";
import { extractFailureFingerprint, maxFingerprintBytes } from "./verification-fingerprint";

export const failureParserTimeoutMs = 5_000;

export interface FailureParser {
  argv: string[];
  cwd: string;
  launch?: VerificationLaunch;
  resolverPath?: string;
}

export function fingerprintVerificationFailure(
  bytes: Buffer,
  checkout: string,
  bindParser: () => FailureParser | undefined,
) {
  if (bytes.length > maxFingerprintBytes) return;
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
