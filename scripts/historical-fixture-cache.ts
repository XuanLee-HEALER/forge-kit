import {
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createSha256 } from "../src/shared/hash";

export type HistoricalFixtureArtifact = {
  name: string;
  file: string;
  sha256: string;
  kind: "archive" | "cli" | "review";
};

export type HistoricalFixtureGroup = {
  revision: string;
  artifacts: readonly HistoricalFixtureArtifact[];
};

export type HistoricalFixtureBuilder = (
  group: HistoricalFixtureGroup,
  missing: readonly HistoricalFixtureArtifact[],
  stagingDir: string,
  signal: AbortSignal,
) => Promise<void>;

type Preparation = {
  outDir: string;
  groups: readonly HistoricalFixtureGroup[];
  build: HistoricalFixtureBuilder;
  signal?: AbortSignal;
};

/** Copy the opened ordinary input into staging without following links. */
export async function stageFixtureCopy(source: string, target: string, signal: AbortSignal) {
  const fd = openRegularFile(source);
  if (fd === undefined) throw new Error("Expected a regular fixture file");
  await pipeline(createReadStream(source, { fd }), createWriteStream(target, { flags: "wx" }), {
    signal,
  });
}

/** Open only ordinary files, including during a concurrent path replacement. */
function openRegularFile(path: string): number | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "ENXIO" || code === "ENODEV") return;
    throw error;
  }

  try {
    if (fstatSync(fd).isFile()) return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  closeSync(fd);
}

/** Hash all bytes of the opened file without following links or blocking on special files. */
export function fixtureMatches(path: string, sha256: string, buffer: Buffer): boolean {
  const fd = openRegularFile(path);
  if (fd === undefined) return false;
  try {
    const hash = createSha256();
    for (let count = readSync(fd, buffer); count > 0; count = readSync(fd, buffer)) {
      hash.update(buffer.subarray(0, count));
    }
    return hash.digest("hex") === sha256;
  } finally {
    closeSync(fd);
  }
}

/** Reuse the argument file only when it is a regular file with identical text. */
function argumentsMatch(path: string, text: string): boolean {
  const fd = openRegularFile(path);
  if (fd === undefined) return false;
  try {
    return readFileSync(fd, "utf8") === text;
  } finally {
    closeSync(fd);
  }
}

/** Render ordered flag/value pairs as POSIX shell words, one pair per line. */
export function fixtureArgumentText(args: readonly string[]): string {
  let text = "";
  for (let index = 0; index < args.length; index += 2) {
    text += `${args[index]} '${args[index + 1].replaceAll("'", "'\\''")}'\n`;
  }
  return text;
}

/** Reuse pinned regular files and publish verified replacements individually from private staging. */
export async function prepareHistoricalFixtures({
  outDir,
  groups,
  build,
  signal = new AbortController().signal,
}: Preparation) {
  outDir = resolve(outDir);
  const manifest = groups.flatMap(({ artifacts }) =>
    artifacts.map(({ name, file, sha256 }) => ({ name, path: join(outDir, file), sha256 })),
  );
  const args = manifest.flatMap(({ name, path }) => ["--fixture-env", `${name}=${path}`]);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  let stagingDir: string | undefined;
  let reused = 0;
  let built = 0;

  try {
    signal.throwIfAborted();
    mkdirSync(outDir, { recursive: true });
    for (const group of groups) {
      const missing = group.artifacts.filter(
        ({ file, sha256 }) => !fixtureMatches(join(outDir, file), sha256, buffer),
      );
      reused += group.artifacts.length - missing.length;
      if (!missing.length) continue;

      const itemNames = missing.map(({ name }) => name).join(", ");
      try {
        stagingDir ??= mkdtempSync(join(outDir, ".prepare-historical-fixtures-"));
        await build(group, missing, stagingDir, signal);
        signal.throwIfAborted();
        for (const { name, file, sha256 } of missing) {
          const source = join(stagingDir, file);
          if (!fixtureMatches(source, sha256, buffer)) throw new Error(`${name}: SHA-256 mismatch`);
          renameSync(source, join(outDir, file));
          built += 1;
        }
      } catch (error) {
        throw new Error(`${itemNames}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    signal.throwIfAborted();
    const argumentPath = join(outDir, "fixture-env-args.txt");
    const text = fixtureArgumentText(args);
    if (!argumentsMatch(argumentPath, text)) {
      stagingDir ??= mkdtempSync(join(outDir, ".prepare-historical-fixtures-"));
      const staged = join(stagingDir, "fixture-env-args.txt");
      writeFileSync(staged, text);
      renameSync(staged, argumentPath);
    }
    return { manifest, args, reused, built };
  } finally {
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
  }
}
