import { sha256Hex } from "../../shared/hash";
import { resolveTaskCheckout } from "../checkout";
import {
  existsSync,
  incompleteRead,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "../../shared/read-observer";
import { join } from "node:path";
import { runGit } from "../../git/git";
import { canonicalizeMaybePath, matchesGlob } from "../../shared/path";
import type { TaskReadAccess, LockedGitlinks, LockedTreeEntry } from "../types";
import {
  coverageAtCheckout,
  excludedTestDirectories,
  ignorableTestPaths,
  ignoredCheckoutPaths,
  type LockedTestCoverage,
  postFreezeTests,
} from "./locked-test-membership";

// Expand gitlinks at the exact revision pinned by the parent. All reads stay local.
function* treeEntries(
  dir: string,
  rev: string,
  globs: string[],
  repo: string,
  capture?: LockedGitlinks,
  archivedCache?: LockedGitlinks,
  uninitialized?: Set<string>,
  prefix = "",
  literalPaths?: Set<string>,
): Generator<LockedTreeEntry> {
  const roots = literalPaths && [
    ...new Set(
      [...literalPaths]
        .filter((path) => path.startsWith(prefix))
        .map((path) => path.slice(prefix.length).split("/")[0]),
    ),
  ];
  const tree = runGit(dir, [
    "--no-replace-objects",
    "--literal-pathspecs",
    "ls-tree",
    "-rz",
    "--full-tree",
    rev,
    ...(roots ? ["--", ...roots] : []),
  ]);
  if (tree.code) throw new Error("Cannot inspect locked tests at " + rev);
  for (const row of tree.stdout.split("\0")) {
    if (!row) continue;
    const tab = row.indexOf("\t");
    const rel = row.slice(tab + 1);
    const [mode, , oid] = row.slice(0, tab).split(" ");
    const path = prefix + rel;
    if (mode === "160000") {
      const reachable = literalPaths
        ? [...literalPaths].some((file) => file.startsWith(path + "/"))
        : globs.some((glob) => {
            const pattern = glob.replace(/\\/g, "/").replace(/^\.\//, "").split("/");
            if (pattern.length === 1) return true;
            const parts = path.split("/");
            for (let i = 0; i < parts.length; i++) {
              if (pattern[i]?.includes("**")) return true;
              if (!pattern[i] || !matchesGlob(parts[i], pattern[i])) return false;
            }
            return pattern.length > parts.length;
          });
      if (!reachable) continue;
      const child = join(dir, rel);
      const key = JSON.stringify([repo, path, oid]);
      const emptyCheckout = !existsSync(child) || !readdirSync(child).length;
      if (emptyCheckout) uninitialized?.add(path + "/");
      if (archivedCache && !existsSync(join(child, ".git")) && Object.hasOwn(archivedCache, key)) {
        yield* archivedCache[key];
        continue;
      }
      let objects = child;
      if (!existsSync(join(child, ".git"))) {
        const stored = runGit(dir, ["rev-parse", "--path-format=absolute", "--git-path", "modules/" + rel]);
        if (!archivedCache || stored.code || !existsSync(stored.stdout.replace(/\n$/, ""))) {
          throw new Error("Initialize submodule to verify locked tests: " + path);
        }
        objects = stored.stdout.replace(/\n$/, "");
      }
      const entries = treeEntries(
        objects,
        oid,
        globs,
        repo,
        capture,
        archivedCache,
        uninitialized,
        path + "/",
        literalPaths,
      );
      if (capture) capture[key] = [];
      for (const entry of entries) {
        if (capture && globs.some((glob) => matchesGlob(entry.path, glob))) capture[key].push(entry);
        yield entry;
      }
    } else if (!literalPaths || literalPaths.has(path)) yield { path, mode, oid };
  }
}

// Exact paths use the same parent-pinned object traversal as frozen test globs.
export function pinnedTreeFiles(dir: string, revision: string, paths: string[]) {
  const files = new Map<string, LockedTreeEntry>();
  if (paths.length) {
    for (const entry of treeEntries(
      dir,
      revision,
      [],
      "",
      undefined,
      undefined,
      undefined,
      "",
      new Set(paths),
    ))
      files.set(entry.path, entry);
  }
  return files;
}

type Hashes = Record<string, string>;
type ScanOptions = {
  /** Restrict capture to new mounts when extending an existing parent's locked globs. */
  newMounts?: ReadonlySet<string>;
  /** Compare locks for one attached repository and branch while retaining the same lock rules. */
  lockAttachment?: { repo: string; branch: string };
  frozen?: Hashes;
  frozenCoverage?: LockedTestCoverage[];
  /** When replacing a lock, new members of its globs must exist at every captured Git revision. */
  priorLock?: { globs: string[]; files: Hashes };
  frozenModes?: Hashes;
  frozenBlobs?: Hashes;
  delivery?: { repo: string; branch?: string; head_sha: string; checkoutDir?: string; postPush?: boolean };
  closing?: boolean;
  gitlinks?: LockedGitlinks;
  frozenOids?: Hashes;
  freezeRefs?: Record<string, string[]>;
  amendedSnapshot?: boolean;
};

/**
 * Capture or compare locked test hashes, modes and Git object identities across task attachments.
 * Return sorted drift paths alongside the snapshot. Enumeration and Git inspection failures throw.
 */
export function scanLockedTests(
  ledger: TaskReadAccess,
  task: string,
  globs: string[],
  options: ScanOptions = {},
) {
  const {
    frozen,
    frozenBlobs = {},
    delivery,
    closing,
    frozenOids = {},
    freezeRefs = {},
    amendedSnapshot,
    priorLock,
  } = options;
  const attachmentPaths = new Map<string, Set<string>>();
  const files: Record<string, string> = Object.create(null);
  const modes: Hashes = Object.create(null);
  const blobs: Record<string, string> = Object.create(null);
  const tracked: Record<string, string> = Object.create(null);
  const revisions: Record<string, string[]> = Object.create(null);
  const gitlinks: LockedGitlinks = Object.create(null);
  const formerlyTracked = Object.keys(frozenBlobs);
  const drift = new Set<string>();
  const coverage: LockedTestCoverage[] = [];
  if (globs.length)
    for (const attachment of ledger.getTaskRepos(task)) {
      if (options.newMounts && !options.newMounts.has(attachment.repo)) continue;
      if (
        options.lockAttachment &&
        (attachment.repo !== options.lockAttachment.repo ||
          attachment.branch !== options.lockAttachment.branch)
      )
        continue;
      const prefix = attachment.repo + "/";
      const { dir, missingWorktree, registered } = resolveTaskCheckout(
        ledger.workbenchRoot,
        attachment,
        true,
      );
      const disk = new Set<string>();
      const byRepository = new Map<string, string[]>();
      const matches = (path: string) => globs.some((glob) => matchesGlob(path, glob));
      const missingOnDisk = new Set<string>();
      const skipped = new Set<string>();
      const mayIgnore = ignorableTestPaths(globs, attachment.repo, frozen, priorLock?.files);
      const boundCheckout = canonicalizeMaybePath(
        attachment.worktree ?? join(ledger.workbenchRoot, attachment.repo),
      );
      const sourceCoverage = coverageAtCheckout(
        options.frozenCoverage,
        attachment.repo,
        attachment.branch,
        boundCheckout,
      );
      const isNew = frozen ? postFreezeTests(sourceCoverage, frozen, globs) : () => false;
      /**
       * Compare matching on-disk tests with the lock, collecting hashes and Git roots only for the
       * primary capture. A delivery checkout can expose drift without replacing captured values.
       */
      function scanCheckout(root: string, capture: boolean) {
        const seen = new Set<string>();
        const bound = registered && realpathSync(root) === boundCheckout;
        const byRoot = new Map<
          string,
          { path: string; relative: string; regular: boolean; mayIgnore: boolean }[]
        >();
        // Follow tracked paths and literal locks even inside otherwise pruned dependencies.
        const inspect = new Set<string>();
        const indexed = existsSync(join(root, ".git"))
          ? runGit(root, ["ls-files", "--recurse-submodules", "-z"])
          : null;
        if (indexed?.code) throw new Error("Cannot enumerate tracked tests in " + root);
        const paths = [
          ...(indexed?.stdout.split("\0") ?? []).filter(matches),
          ...globs.filter((g) => !/[*?]/.test(g)),
        ];
        for (const rel of paths) {
          const parts = rel.replace(/^\.\//, "").split("/");
          for (let i = 1; i <= parts.length; i++) inspect.add(parts.slice(0, i).join("/"));
        }
        /**
         * Recurse through scan-eligible entries, retaining tracked or literal test paths inside pruned
         * dependencies. Only regular files can contribute captured hashes.
         */
        function visit(parent: string, gitRoot: string, pruned = false) {
          for (const entry of readdirSync(join(root, parent), { withFileTypes: true })) {
            const path = parent ? parent + "/" + entry.name : entry.name;
            const insideDependency = pruned || excludedTestDirectories.has(entry.name);
            if (entry.name === ".git" || (insideDependency && !inspect.has(path))) continue;
            if (entry.isDirectory()) {
              visit(path, existsSync(join(root, path, ".git")) ? path : gitRoot, insideDependency);
              continue;
            }
            if (!frozen && entry.isSymbolicLink()) skipped.add(sha256Hex(path));
            const regular = entry.isFile();
            if (!matches(path) || (regular && (bound || !capture) && isNew(path))) continue;
            const tests = byRoot.get(gitRoot) ?? [];
            if (!byRoot.has(gitRoot)) byRoot.set(gitRoot, tests);
            tests.push({
              path,
              relative: gitRoot ? path.slice(gitRoot.length + 1) : path,
              regular,
              mayIgnore: regular && (!frozen || (bound && sourceCoverage !== undefined)) && mayIgnore(path),
            });
          }
        }
        if (existsSync(root)) visit("", "");
        for (const [gitRoot, tests] of byRoot) {
          const ignored = ignoredCheckoutPaths(
            join(root, gitRoot),
            tests.filter((test) => test.mayIgnore).map((test) => test.relative),
          );
          if (!ignored) throw new Error("Cannot inspect ignored tests in " + join(root, gitRoot));
          for (const test of tests) {
            const { path } = test;
            if (test.mayIgnore && ignored.has(test.relative)) {
              if (!frozen && capture) skipped.add(sha256Hex(path));
              continue;
            }
            const key = prefix + path;
            seen.add(key);
            if (!test.regular) {
              drift.add(key);
              continue;
            }
            const mode = statSync(join(root, path)).mode & 0o100 ? "100755" : "100644";
            if (
              (modes[key] && modes[key] !== mode) ||
              (options.frozenModes?.[key] && options.frozenModes[key] !== mode)
            )
              drift.add(key);
            const hash = sha256Hex(readFileSync(join(root, path)));
            if ((files[key] !== undefined && files[key] !== hash) || (frozen && frozen[key] !== hash))
              drift.add(key);
            if (capture) {
              modes[key] = mode;
              files[key] = hash;
              disk.add(path);
              const paths = byRepository.get(gitRoot) ?? [];
              if (!byRepository.has(gitRoot)) byRepository.set(gitRoot, paths);
              paths.push(test.relative);
            }
          }
        }
        for (const key of Object.keys(frozen ?? {})) {
          if (key.startsWith(prefix) && !seen.has(key))
            (capture && archived ? missingOnDisk : drift).add(key);
        }
      }
      // Close and post-push readiness establish delivery separately for deleted branches.
      const branchRef = "refs/heads/" + attachment.branch;
      const branch = missingWorktree
        ? runGit(dir, ["rev-parse", "--verify", "--quiet", branchRef])
        : undefined;
      // Quiet verification reports a missing ref as exit 1 without a diagnostic.
      if (branch?.code && (branch.code !== 1 || branch.stderr || branch.stdout || branch.termination))
        incompleteRead();
      const surviving = branch?.stdout.trim();
      const delivered = surviving || attachment.head_sha;
      if (
        !frozen &&
        missingWorktree &&
        surviving &&
        runGit(dir, ["rev-parse", "--verify", "HEAD"]).stdout.trim() !== surviving
      )
        throw new Error(
          "Cannot capture a working-tree snapshot: restore the worktree for " + attachment.branch,
        );
      const candidate = delivery?.repo === attachment.repo ? delivery : undefined;
      const postPush = candidate?.postPush && candidate.branch === attachment.branch;
      const archived =
        delivered &&
        existsSync(join(dir, ".git")) &&
        ((frozen && missingWorktree && surviving) ||
          ((closing || postPush) && runGit(dir, ["show-ref", "--verify", "--quiet", branchRef]).code === 1));
      const scannedDiskPath = !archived && existsSync(dir) ? realpathSync(dir) : null;
      if (scannedDiskPath) scanCheckout(dir, true);
      if (!frozen) {
        const prior = attachmentPaths.get(attachment.repo);
        if (prior) {
          for (const path of new Set([...prior, ...disk])) {
            if (!prior.has(path) || !disk.has(path))
              drift.add(prefix + path + " (" + attachment.branch + ")");
          }
        } else attachmentPaths.set(attachment.repo, disk);
      }
      if (
        candidate?.checkoutDir &&
        !(postPush && archived) &&
        realpathSync(candidate.checkoutDir) !== scannedDiskPath
      ) {
        scanCheckout(candidate.checkoutDir, false);
      }
      const committedAdditions =
        priorLock && !amendedSnapshot
          ? [...disk].filter(
              (path) =>
                !Object.hasOwn(priorLock.files, prefix + path) &&
                priorLock.globs.some((glob) => matchesGlob(path, glob)),
            )
          : [];
      if (!existsSync(join(dir, ".git"))) {
        for (const path of committedAdditions) drift.add(prefix + path);
        for (const key of formerlyTracked) if (key.startsWith(prefix)) drift.add(key);
        continue;
      }
      const refs = new Set<string>();
      for (const ref of archived ? [delivered!] : ["HEAD", "refs/heads/" + attachment.branch]) {
        const rev = runGit(dir, ["rev-parse", "--verify", "--quiet", ref]);
        if (!rev.code) refs.add(rev.stdout.trim());
        else if (rev.code !== 1) throw new Error("Cannot resolve locked test revision: " + ref);
      }
      // New mounts are accepted at the closed commit. Check that tree as well as the live
      // checkout so later non-test changes cannot invalidate or replace the closure snapshot.
      if (options.newMounts && attachment.head_sha) refs.add(attachment.head_sha);
      if (!refs.size) for (const path of committedAdditions) drift.add(prefix + path);
      if (!frozen && scannedDiskPath && registered && refs.size && boundCheckout === scannedDiskPath) {
        coverage.push({
          repo: attachment.repo,
          branch: attachment.branch,
          checkout_sha256: sha256Hex(scannedDiskPath),
          skipped_paths_sha256: [...skipped],
        });
      }
      revisions[attachment.repo] = [...new Set([...(revisions[attachment.repo] ?? []), ...refs])];
      if (candidate && /^[a-f0-9]{7,64}$/i.test(candidate.head_sha)) refs.add(candidate.head_sha);
      const workingOids = new Map<string, string>();
      for (const [gitRoot, paths] of byRepository) {
        for (let start = 0; start < paths.length; start += 128) {
          const batch = paths.slice(start, start + 128);
          const result = runGit(join(dir, gitRoot), ["hash-object", "--", ...batch]);
          if (result.code) throw new Error("Cannot normalize locked tests in " + attachment.repo);
          const ids = result.stdout.trim().split("\n");
          if (ids.length !== batch.length) throw new Error("Incomplete Git hashes for " + attachment.repo);
          batch.forEach((rel, i) => {
            const path = gitRoot ? gitRoot + "/" + rel : rel;
            workingOids.set(path, ids[i]);
            blobs[prefix + path] = ids[i];
          });
        }
      }
      for (const rev of refs) {
        const isDelivery = archived || rev === candidate?.head_sha;
        const seen = new Set<string>();
        const uninitialized = new Set<string>();
        for (const { path, mode, oid } of treeEntries(
          dir,
          rev,
          globs,
          attachment.repo,
          frozen ? undefined : gitlinks,
          archived ? options.gitlinks : undefined,
          uninitialized,
        )) {
          // Exclude proven additions using the freeze source even when inspecting a delivery tree.
          if (!matches(path) || isNew(path)) continue;
          const key = prefix + path;
          seen.add(key);
          const expectedMode = options.frozenModes?.[key] ?? modes[key];
          if (!amendedSnapshot && expectedMode && mode !== expectedMode) drift.add(key);
          if (
            archived ||
            (missingOnDisk.has(key) && [...uninitialized].some((root) => path.startsWith(root)))
          ) {
            missingOnDisk.delete(key);
            if (!frozen?.[key] || !/^100(644|755)$/.test(mode) || frozenOids[key] !== oid) drift.add(key);
            else files[key] = frozen[key];
            continue;
          }
          if (amendedSnapshot) {
            if (disk.has(path)) tracked[key] = workingOids.get(path)!;
            continue;
          }
          if (!disk.has(path) || !/^100(644|755)$/.test(mode)) {
            drift.add(key);
            continue;
          }
          tracked[key] = oid;
          const expectedOid = isDelivery ? frozenOids[key] : frozenBlobs[key];
          if ((expectedOid && expectedOid !== oid) || workingOids.get(path) !== oid) drift.add(key);
        }
        for (const path of options.newMounts ? disk : committedAdditions) {
          if (!seen.has(prefix + path)) drift.add(prefix + path);
        }
        // A file may be untracked at freeze, then committed and deleted before the next status check.
        const anchors = freezeRefs[attachment.repo] ?? [];
        if (frozen && !isDelivery && !anchors.includes(rev)) {
          const absent = Object.keys(frozen).filter(
            (key) => key.startsWith(prefix) && !seen.has(key) && !frozenBlobs[key],
          );
          if (absent.length) {
            const history = runGit(dir, [
              "--literal-pathspecs",
              "log",
              "--full-history",
              "-m",
              "--no-renames",
              "--diff-filter=D",
              "--format=",
              "--name-only",
              "-z",
              rev,
              ...anchors.map((sha) => "^" + sha),
              "--",
              ...absent.map((key) => key.slice(prefix.length)),
            ]);
            if (history.code) throw new Error("Cannot inspect locked test history at " + rev);
            for (const path of history.stdout.split("\0")) if (path) drift.add(prefix + path);
          }
        }
        for (const key of isDelivery ? Object.keys(frozen ?? {}) : formerlyTracked) {
          if (key.startsWith(prefix) && !seen.has(key)) drift.add(key);
        }
      }
      for (const key of missingOnDisk) drift.add(key);
      if (!refs.size) for (const key of formerlyTracked) if (key.startsWith(prefix)) drift.add(key);
    }
  return { files, modes, blobs, tracked, revisions, gitlinks, coverage, drift: [...drift].sort() };
}
