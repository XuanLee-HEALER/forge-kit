import type { Database } from "bun:sqlite";
import { withImmediateTx } from "../../ledger/base/transactions";
import { validFixtureName } from "../../shared/fixture-name";
import { createSha256 } from "../../shared/hash";
import {
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { createTemporaryDirectory } from "./verification-temp";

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
 * Stream a regular file into SHA-256. Reject a symlink or nonregular source and propagate
 * read failures.
 */
function digestFile(path: string) {
  const source = openSync(path, fileFlags);
  try {
    return digestDescriptor(source);
  } finally {
    closeSync(source);
  }
}

/** Hash already-opened fixture bytes, even if a cleanup removes the original pathname. */
function digestDescriptor(source: number, destination?: number) {
  checkRegularFixture(source);
  const hash = createSha256();
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let bytes: number;
  let offset = 0;
  while ((bytes = readSync(source, buffer, 0, buffer.length, offset)) > 0) {
    offset += bytes;
    const chunk = buffer.subarray(0, bytes);
    hash.update(chunk);
    if (destination !== undefined) writeFileSync(destination, chunk);
  }
  return hash.digest("hex");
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

/** Observe supplied fixture bytes without creating snapshots or materializing files. */
export function observeFixtureDigests(entries: readonly string[]) {
  const digests: Record<string, string> = {};
  for (const [name, path] of fixtureEntries(entries)) {
    try {
      digests[name] = digestFile(path);
    } catch {
      throw copyError(name);
    }
  }
  return digests;
}

function copyError(name: string) {
  return new Error(
    "Cannot copy fixture " + name + "; supply a readable regular file with no symlink at its final path",
  );
}

/** Hold immutable, unlinked fixture snapshots while queued. Process exit releases their storage. */
export function captureVerificationFixtures(checkout: string, root: string, entries: string[], db: Database) {
  const sources = new Map<string, number>();
  const snapshots = new Map<string, number>();
  const digests: Record<string, string> = {};
  function dispose() {
    for (const [name, fd] of snapshots) {
      snapshots.delete(name);
      closeSync(fd);
    }
  }
  try {
    try {
      withImmediateTx(db, () => {
        for (const [name, source] of fixtureEntries(entries)) {
          try {
            const fd = openSync(source, fileFlags);
            sources.set(name, fd);
            checkRegularFixture(fd);
          } catch {
            throw copyError(name);
          }
        }
      });
      const temporary = createTemporaryDirectory(checkout, root);
      try {
        for (const name of sources.keys()) {
          try {
            const path = join(temporary, name);
            const fd = openSync(path, "wx+", 0o400);
            snapshots.set(name, fd);
            unlinkSync(path);
          } catch {
            throw copyError(name);
          }
        }
      } finally {
        rmSync(temporary, { recursive: true, force: true });
      }
      for (const [name, source] of sources) {
        try {
          digests[name] = digestDescriptor(source, snapshots.get(name)!);
        } catch {
          throw copyError(name);
        }
      }
    } finally {
      for (const source of sources.values()) closeSync(source);
    }
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    digests,
    dispose,
    /** Publish private fixture files after acquiring a slot, then release the queued snapshots. */
    materialize(temporary: string) {
      const env: Record<string, string> = {};
      const dir = join(temporary, "fixtures");
      try {
        mkdirSync(dir, { mode: 0o700 });
        for (const [name, source] of snapshots) {
          const path = join(dir, name);
          const destination = openSync(path, "wx", 0o400);
          try {
            if (digestDescriptor(source, destination) !== digests[name]) throw new Error("Snapshot changed");
          } catch {
            throw copyError(name);
          } finally {
            closeSync(destination);
          }
          snapshots.delete(name);
          closeSync(source);
          env[name] = path;
        }
      } finally {
        dispose();
      }
      return {
        env,
        digests,
        verify() {
          for (const [key, path] of Object.entries(env))
            if (digestFile(path) !== digests[key]) throw new Error("Verification changed fixture " + key);
        },
      };
    },
  };
}
