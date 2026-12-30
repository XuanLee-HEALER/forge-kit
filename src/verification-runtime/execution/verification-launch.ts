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
  checkoutRelative?: string;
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
  inspect?: (candidate: Candidate) => boolean | undefined,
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
    const fixed = inspect?.(candidate);
    if (fixed === false) continue;
    if (fixed === true) return candidate;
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

/** Complete a bound read, marking a ctime-only change as an unstable observation. */
function readVerificationFile(path: string, expectedBlob?: { oid: string; mismatchMessage: string }) {
  const target = realpathSync.native(path);
  const stat = statSync(target, { bigint: true });
  if (!stat.isFile()) throw new Error("Expected regular verification file: " + path);
  const version = stamp(stat);
  const ctimeNs = stat.ctimeNs.toString();
  const changed = () => new Error("Verification file changed during inspection: " + path);
  let stable = true;
  const checkStat = (current: BigIntStats) => {
    if (!current.isFile() || stamp(current) !== version) throw changed();
    if (current.ctimeNs !== stat.ctimeNs) stable = false;
  };
  const check = (fd: number) => {
    checkStat(fstatSync(fd, { bigint: true }));
    checkStat(statSync(path, { bigint: true }));
    checkStat(statSync(target, { bigint: true }));
    if (realpathSync.native(path) !== target) throw changed();
  };
  const sha256 = withBoundRegularFile(
    target,
    stat,
    (fd, opened) => {
      checkStat(opened);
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
  return { file: { path, target, version, ctimeNs, sha256 }, stable };
}

/** Return only stable evidence, repeating one complete read after ctime-only drift. */
export function verificationFileVersion(
  path: string,
  expectedBlob?: { oid: string; mismatchMessage: string },
): FileVersion {
  const first = readVerificationFile(path, expectedBlob);
  if (first.stable) return first.file;
  const next = readVerificationFile(path, expectedBlob);
  if (!next.stable || !sameVerificationFile(first.file, next.file))
    throw new Error("Verification file changed during inspection: " + path);
  return next.file;
}

/** Capture a file version only when the declaration check read that same physical version. */
export function observeVerificationInput(versions: FileVersion[], path: string, verify: () => void) {
  let before = verificationFileVersion(path);
  for (let attempt = 0; attempt < 2; attempt++) {
    verify();
    const after = verificationFileVersion(path);
    if (sameVerificationFile(before, after, true)) {
      versions.push(after);
      return;
    }
    if (!sameVerificationFile(before, after)) break;
    before = after;
  }
  throw new Error("Verification input changed during inspection: " + path);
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
