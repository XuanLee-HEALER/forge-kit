import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { pinnedTreeFiles } from "../git/pinned-tree";
import { interpreterScript } from "../command-analysis/action-program";
import { isPathWithin } from "../shared/fs-safe";
import { sha256Hex } from "../shared/hash";
import { localPath, readRequired, relativePath } from "../shared/local-files";
import { accessSync, observePath, realpathSync, statSync } from "../shared/read-observer";
import type { Action } from "../workbench/instance-actions";
import type { verificationDirectory } from "../workbench/instance-verification";

/** Wrap each declared file check in the caller's execution-time file version observation. */
export type VerificationInputObserver = (file: string, verify: () => void, checkoutRelative?: string) => void;

/** Hash literal file bytes as a Git blob, in the object format used by the target repository. */
function gitBlobOid(bytes: Buffer, oid: string) {
  return createHash(oid.length === 64 ? "sha256" : "sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
}

/**
 * Bind explicit paths to target Git objects or instance bytes. Absolute external programs
 * and bare commands contribute their declared argv only. Each execution can check its own copies.
 */
export function verificationActionBindings(
  root: string,
  head: string,
  action: Action,
  argv: string[],
  directory: ReturnType<typeof verificationDirectory>,
  selectedDir: string,
  digests = new Map<string, string>(),
  recordMissingInputs = false,
) {
  const parser = action.purpose === "parse";
  const label = parser ? "Failure parser" : "Verification";
  const projectFiles = new Map<string, boolean>();
  const hostFiles = new Map<string, boolean>();
  const instanceDir = join(root, ".workbench");
  const missingAllowed = new Set<string>();
  const bind = (path: string, executable = false, declaredInput = false) => {
    if (isAbsolute(path)) {
      if (executable && !isPathWithin(instanceDir, path)) return;
      const managed = isPathWithin(root, path);
      if (managed && path.split("/").includes(".."))
        throw new Error("Verification input traverses a parent directory: " + path);
      const file = managed ? localPath(root, relative(root, path)) : path;
      hostFiles.set(file, executable || hostFiles.get(file) === true);
      return;
    }
    const rel = relativePath(path);
    if (directory.target === "checkout") {
      const file = join(directory.path, rel);
      projectFiles.set(file, executable || projectFiles.get(file) === true);
      if (declaredInput && recordMissingInputs) missingAllowed.add(file);
    } else {
      const file = localPath(directory.path, rel);
      hostFiles.set(file, executable || hostFiles.get(file) === true);
      if (declaredInput && recordMissingInputs) missingAllowed.add(file);
    }
  };
  if (argv[0].includes("/")) bind(argv[0], true);
  const script = interpreterScript(argv);
  if (script) bind(script);
  for (const input of action.inputs ?? []) bind(input, false, true);

  const entries = pinnedTreeFiles(selectedDir, head, [...projectFiles.keys()]);
  const pinned = [...projectFiles].map(([path, executable]) => {
    const entry = entries.get(path);
    if (!entry && missingAllowed.has(path)) return { path, mode: "missing", oid: null };
    if (!entry || !["100644", "100755"].includes(entry.mode))
      throw new Error(
        (parser ? "Missing regular failure parser file" : "Missing verification file") +
          " at selected commit: " +
          path,
      );
    if (executable && entry.mode !== "100755")
      throw new Error(label + " program is not executable at selected commit: " + path);
    return entry;
  });
  const files = [...hostFiles.keys()].sort().map((path) => {
    if (missingAllowed.has(path) && !statSync(path, { throwIfNoEntry: false }))
      return { path, target: path, digest: null };
    if (hostFiles.get(path)) accessSync(path, constants.X_OK);
    const target = realpathSync(path);
    if (isPathWithin(root, path) && target !== path)
      throw new Error("Verification input points outside the workbench: " + relative(root, path));
    let digest = digests.get(target);
    if (digest) observePath(target, "content");
    else {
      digest = sha256Hex(readRequired(target));
      digests.set(target, digest);
    }
    return { path, target, digest };
  });
  return {
    policy: [
      argv,
      [directory.target, directory.target === "instance" ? relative(root, directory.path) : directory.path],
      files.map(({ path, digest }) => [isPathWithin(root, path) ? relative(root, path) : path, digest]),
      pinned,
    ],
    /** Reject changed paths, bytes or tracked modes and return the validated execution paths. */
    check(executionDir: string, observe: VerificationInputObserver = (_file, verify) => verify()) {
      const paths: string[] = [];
      for (const { path, mode, oid } of pinned) {
        if (oid === null) throw new Error("Missing verification file at selected commit: " + path);
        const file = localPath(executionDir, path);
        observe(
          file,
          () => {
            const actualMode = statSync(file).mode & 0o100 ? "100755" : "100644";
            if (actualMode !== mode || gitBlobOid(readRequired(file), oid) !== oid)
              throw new Error(label + " checkout file has changed: " + path);
            if (projectFiles.get(path)) accessSync(file, constants.X_OK);
          },
          path,
        );
        paths.push(file);
      }
      for (const { path, target, digest } of files) {
        if (digest === null) throw new Error("Missing verification file: " + path);
        observe(path, () => {
          if (realpathSync(path) !== target || sha256Hex(readRequired(path)) !== digest)
            throw new Error(label + " instance file has changed: " + path);
          if (hostFiles.get(path)) accessSync(path, constants.X_OK);
        });
        paths.push(path);
      }
      return paths;
    },
  };
}
