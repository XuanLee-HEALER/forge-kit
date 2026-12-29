import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  fstatSync,
  readSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { delimiter, isAbsolute } from "node:path";
import { withBoundRegularFile } from "../../shared/fs-safe";

export interface FileVersion {
  path: string;
  target: string;
  version: string;
  ctimeNs: string;
  sha256: string;
}

export interface VerificationLaunch {
  program: string;
  absolutePathOnly: boolean;
  cwd: string;
  selected: FileVersion;
  inputs: FileVersion[];
}

interface Candidate {
  path: string;
  relativeEntry: boolean;
}

/** Select the first regular executable, preserving the lexical candidate and search entry kind. */
export function selectVerificationProgram(
  program: string,
  cwd: string,
  path: string | undefined,
  absolutePathOnly: boolean,
): Candidate {
  const absolute = isAbsolute(program);
  const candidates =
    absolute || program.includes("/")
      ? [{ path: absolute ? program : cwd + "/" + program, relativeEntry: false }]
      : (path ?? (absolutePathOnly ? "" : "/usr/bin:/bin"))
          .split(delimiter)
          .filter((entry) => !absolutePathOnly || isAbsolute(entry))
          .map((entry) => ({
            path: (isAbsolute(entry) ? entry : cwd + "/" + entry) + "/" + program,
            relativeEntry: !isAbsolute(entry),
          }));
  for (const candidate of candidates) {
    try {
      const stat = statSync(candidate.path, { throwIfNoEntry: false });
      if (!stat?.isFile() || !(stat.mode & 0o111)) continue;
      accessSync(candidate.path, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
  }
  throw new Error("Verification program is not executable: " + program);
}

/** Use the stable identity, permissions and byte digest in execution keys. */
export function verificationFileKey({ path, target, version, sha256 }: FileVersion) {
  return { path, target, version, sha256 };
}

/** Compare two observations; include ctime when bracketing a single inspection. */
export function sameVerificationFile(a: FileVersion, b: FileVersion, strict = false): boolean {
  return (
    a.path === b.path &&
    a.target === b.target &&
    a.version === b.version &&
    a.sha256 === b.sha256 &&
    (!strict || a.ctimeNs === b.ctimeNs)
  );
}

function stamp(stat: BigIntStats) {
  return [stat.dev, stat.ino, stat.mode, stat.uid, stat.gid, stat.size, stat.mtimeNs].join(":");
}

/** Observe stable identity and bytes from a bound descriptor, rejecting mutation during inspection. */
export function verificationFileVersion(
  path: string,
  expectedBlob?: { oid: string; mismatchMessage: string },
): FileVersion {
  const target = realpathSync.native(path);
  const stat = statSync(target, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected regular verification file: " + path);
  const version = stamp(stat);
  const ctimeNs = stat.ctimeNs.toString();
  const changed = () => new Error("Verification file changed during inspection: " + path);
  const matches = (current: BigIntStats) =>
    current.isFile() && stamp(current) === version && current.ctimeNs === stat.ctimeNs;
  const check = (fd: number) => {
    if (
      !matches(fstatSync(fd, { bigint: true })) ||
      !matches(statSync(path, { bigint: true })) ||
      !matches(statSync(target, { bigint: true })) ||
      realpathSync.native(path) !== target
    )
      throw changed();
  };
  const sha256 = withBoundRegularFile(
    target,
    stat,
    (fd) => {
      check(fd);
      const hash = createHash("sha256");
      const blob =
        expectedBlob &&
        createHash(expectedBlob.oid.length === 64 ? "sha256" : "sha1").update("blob " + stat.size + "\0");
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      let count = 0;
      let size = 0n;
      while ((count = readSync(fd, buffer, 0, buffer.length, null)) > 0) {
        const bytes = buffer.subarray(0, count);
        hash.update(bytes);
        blob?.update(bytes);
        size += BigInt(count);
      }
      check(fd);
      if (size !== stat.size) throw changed();
      if (expectedBlob && blob?.digest("hex") !== expectedBlob.oid)
        throw new Error(expectedBlob.mismatchMessage);
      return hash.digest("hex");
    },
    changed().message,
  );
  return { path, target, version, ctimeNs, sha256 };
}

/** Capture a file version only when the declaration check read that same physical version. */
export function observeVerificationInput(versions: FileVersion[], path: string, verify: () => void) {
  const before = verificationFileVersion(path);
  verify();
  const after = verificationFileVersion(path);
  if (!sameVerificationFile(before, after, true))
    throw new Error("Verification input changed during inspection: " + path);
  versions.push(after);
}

/** Recheck the selected candidate and inputs immediately before the supervised system launch. */
export function verificationExecutable(
  launch: VerificationLaunch,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string {
  const changed = () => new Error("Verification program or inputs changed before launch: " + launch.program);
  if (realpathSync.native(cwd) !== launch.cwd) throw changed();
  const { path } = selectVerificationProgram(launch.program, launch.cwd, env.PATH, launch.absolutePathOnly);
  if (path !== launch.selected.path) throw changed();
  for (const expected of [launch.selected, ...launch.inputs]) {
    const current = verificationFileVersion(expected.path);
    if (!sameVerificationFile(current, expected)) throw changed();
  }
  return launch.selected.target;
}
