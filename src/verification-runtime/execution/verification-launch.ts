import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute } from "node:path";

export interface FileVersion {
  path: string;
  target: string;
  version: string;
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

/** Observe the physical file identity and reject a redirect or mutation during the observation. */
export function verificationFileVersion(path: string): FileVersion {
  const stamp = (file: string) => {
    const stat = statSync(file, { bigint: true });
    if (!stat.isFile()) throw new Error("Expected regular verification file: " + path);
    return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  };
  const target = realpathSync.native(path);
  const version = stamp(target);
  if (stamp(path) !== version || realpathSync.native(path) !== target)
    throw new Error("Verification file changed during inspection: " + path);
  return { path, target, version };
}

/** Capture a file version only when the declaration check read that same physical version. */
export function observeVerificationInput(versions: FileVersion[], path: string, verify: () => void) {
  const before = verificationFileVersion(path);
  verify();
  const after = verificationFileVersion(path);
  if (before.target !== after.target || before.version !== after.version)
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
    if (current.target !== expected.target || current.version !== expected.version) throw changed();
  }
  return launch.selected.target;
}
