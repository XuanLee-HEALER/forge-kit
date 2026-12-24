import { sha256Hex } from "../../shared/hash";
import { fstatSync, lstatSync, readSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { withBoundRegularFile } from "../../shared/fs-safe";
import { fingerprintVerificationFailure, type FailureParser } from "../failure-parser/failure-parser";
import { failureSubset } from "../../verification-contracts/verification-fingerprint";
import type { VerificationStageResult } from "../../verification-contracts/verification-receipt";

const officialLogName = /^verify-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.log$/;

/**
 * Recompute a stage’s failure fingerprint from its witnessed log in the task’s verification directory.
 * Bind the bounded read to the inspected file and require unchanged metadata, path and digest.
 * An over-limit receipt stays ineligible after log retention. For other failures, return undefined
 * when the evidence is missing, invalid, unreadable or disagrees with the stage.
 */
export function recordedFailureFingerprint(
  root: string,
  task: string,
  stage: VerificationStageResult,
  bindParser: (checkout: string) => FailureParser | undefined,
  maxInputBytes: number,
) {
  if (stage.failure_parser_input_over_limit === true) return "over_limit";
  const path = stage.log_path;
  if (typeof path !== "string" || !officialLogName.test(basename(path))) return;

  try {
    let directory = realpathSync(root);
    for (const name of [".workbench", "runs", task, "verify"]) {
      directory = join(directory, name);
      if (!lstatSync(directory).isDirectory()) return;
    }
    const file = join(directory, basename(path));
    if (
      !isAbsolute(path) ||
      resolve(path) !== join(resolve(root), ".workbench", "runs", task, "verify", basename(path)) ||
      realpathSync(path) !== file
    )
      return;
    const before = lstatSync(file, { bigint: true });
    if (!before.isFile()) return;
    return withBoundRegularFile(file, before, (fd, opened) => {
      /** Compare observed size and nanosecond change times before trusting the digest check. */
      const sameContents = (after: typeof before) =>
        before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
      /** Require the same regular file identity as well as unchanged content metadata. */
      const unchanged = (after: typeof before) =>
        after.isFile() && before.dev === after.dev && before.ino === after.ino && sameContents(after);
      const unchangedPath = () =>
        unchanged(fstatSync(fd, { bigint: true })) &&
        unchanged(lstatSync(file, { bigint: true })) &&
        realpathSync(path) === file;
      if (!sameContents(opened)) return;
      // A bound file's size can rule out legacy logs without a comparable witness.
      if (opened.size > maxInputBytes) return unchangedPath() ? "over_limit" : undefined;
      const witness = stage.output_boundary;
      if (
        witness?.version !== 1 ||
        witness.sha256 !== stage.output_sha256 ||
        typeof witness.checkout !== "string" ||
        !isAbsolute(witness.checkout)
      )
        return;
      const checkout = witness.checkout;
      const bytes = Buffer.alloc(Number(before.size));
      let offset = 0;
      while (offset < bytes.length) {
        const read = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!read) return;
        offset += read;
      }
      if (!unchangedPath() || sha256Hex(bytes) !== witness.sha256) return;
      const fingerprint = fingerprintVerificationFailure(
        bytes,
        checkout,
        () => bindParser(checkout),
        maxInputBytes,
      );
      if (
        "failure_fingerprint" in stage &&
        (!failureSubset(fingerprint, stage.failure_fingerprint) ||
          !failureSubset(stage.failure_fingerprint, fingerprint))
      )
        return;
      return fingerprint;
    });
  } catch {
    return;
  }
}
