import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { extractFailureFingerprint, maxFingerprintBytes } from "./verification-fingerprint";

// @ts-expect-error Bun embeds the bounded runner in the bundled CLI.
import runner from "./failure-parser-process.ts" with { type: "text" };

export const failureParserTimeoutMs = 5_000;

export interface FailureParser {
  argv: string[];
  cwd: string;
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
    const result = spawnSync(process.execPath, ["-e", runner], {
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
