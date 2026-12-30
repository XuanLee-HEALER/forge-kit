import { validFixtureName } from "../../shared/fixture-name";
import { createSha256 } from "../../shared/hash";
import { closeSync, constants, fstatSync, mkdirSync, openSync, readSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Legacy fixture argument errors contain a safe usage hint or validated fixture name only. */
export class FixtureArgumentError extends Error {}

/** Validate fixture declarations without touching the underlying file paths. */
export function fixtureEntries(entries: readonly string[]) {
  const parsed = new Map<string, string>();
  for (const entry of entries) {
    const separator = entry.indexOf("=");
    const name = entry.slice(0, separator);
    const source = entry.slice(separator + 1);
    // A fixture may name its file, but must never override Git, Bun or other runtime settings.
    if (separator < 1 || !validFixtureName(name) || !isAbsolute(source))
      throw new FixtureArgumentError(
        "Expected --fixture-env NAME=/absolute/file with a FORGE_FIXTURE_ prefix or _TEST_FILE, _TEST_ARCHIVE, _FIXTURE_FILE or _FIXTURE_ARCHIVE suffix",
      );
    if (parsed.has(name)) throw new FixtureArgumentError("Duplicate fixture name: " + name);
    parsed.set(name, source);
  }
  return parsed;
}

const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Stream a regular file into SHA-256, optionally copying the same bytes to a caller-owned
 * descriptor. Reject a symlink or nonregular source and propagate read or write failures.
 */
function digestFile(path: string, destination?: number) {
  const source = openSync(path, fileFlags);
  try {
    checkRegularFixture(source);
    const hash = createSha256();
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes: number;
    while ((bytes = readSync(source, buffer, 0, buffer.length, null)) > 0) {
      const chunk = buffer.subarray(0, bytes);
      hash.update(chunk);
      if (destination !== undefined) writeFileSync(destination, chunk);
    }
    return hash.digest("hex");
  } finally {
    closeSync(source);
  }
}

/** Use the same descriptor checks for preflight and copying, without reading fixture bytes. */
function checkRegularFixture(fd: number) {
  const stat = fstatSync(fd);
  if (!stat.isFile() || !(stat.mode & 0o444)) throw new Error("Expected a readable regular file");
}

/** Verify explicitly supplied required fixture names and file types before checkout. */
export function preflightVerificationFixtures(entries: readonly string[], required: ReadonlySet<string>) {
  const parsed = fixtureEntries(entries);
  const missing: string[] = [];
  for (const name of required) {
    const path = parsed.get(name);
    if (!path) {
      missing.push(name);
      continue;
    }
    try {
      const fd = openSync(path, fileFlags);
      try {
        checkRegularFixture(fd);
      } finally {
        closeSync(fd);
      }
    } catch {
      missing.push(name);
    }
  }
  if (missing.length)
    throw new Error(
      "Missing required fixtures: " +
        missing.join(", ") +
        "; supply --fixture-env NAME=/absolute/file with a readable regular file and no final symlink",
    );
}

export function copyVerificationFixtures(temporary: string, entries: string[]) {
  const env: Record<string, string> = {};
  const digests: Record<string, string> = {};
  const dir = join(temporary, "fixtures");
  mkdirSync(dir, { mode: 0o700 });
  for (const [name, source] of fixtureEntries(entries)) {
    const path = join(dir, name);
    const destination = openSync(path, "wx", 0o400);
    try {
      digests[name] = digestFile(source, destination);
    } catch {
      throw new Error(
        "Cannot copy fixture " + name + "; supply a readable regular file with no symlink at its final path",
      );
    } finally {
      closeSync(destination);
    }
    env[name] = path;
  }
  return {
    env,
    digests,
    verify() {
      for (const [key, path] of Object.entries(env))
        if (digestFile(path) !== digests[key]) throw new Error("Verification changed fixture " + key);
    },
  };
}
