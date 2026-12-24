import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Command, InvalidArgumentError } from "commander";
import { readChangedCommitPaths } from "../src/git/changed-paths";
import { isOid, offlineGitInvocation, runProcess } from "../src/git/git";

const fullSuitePaths = new Set([
  "bun.lock",
  "tsconfig.json",
  "biome.json",
  "scripts/test-all.ts",
  "scripts/test-suite-plan.ts",
  "scripts/test-suite-scheduling.ts",
  "scripts/test-affected.ts",
  "scripts/build.ts",
]);

const testDomains: Record<string, string[]> = {
  "src/guard": ["guard", "hooks"],
  "src/workbench": ["instance", "workbench"],
  "src/workbench-ops": ["instance", "workbench"],
  "src/assets": ["instance", "workbench"],
  "src/workflow": ["instance", "workbench", "verify"],
  "src/verification-contracts": ["verify"],
  "src/verification-runtime": ["verify"],
  "src/cli-base": ["cli"],
  "src/hook-protocol": ["hooks"],
  "src/rollout": ["audit"],
  "src/verify": ["verify"],
  "src/ledger": ["ledger", "audit"],
  "src/ship": ["ship"],
  "src/ui": ["ui"],
  ui: ["ui"],
  "src/cli": ["cli"],
  "src/cli/ledger": ["ledger", "audit"],
  "src/workbench/runtime-config.ts": ["rt"],
  "src/workbench/task-run-directory.ts": ["ledger", "audit"],
  "src/workbench/verification-defaults.ts": ["verify"],
  "src/verify/execution/instance-stage-command.ts": ["instance", "workbench"],
  "src/verify/execution/instance-stage-runner.ts": ["instance", "workbench"],
  "src/ledger/delivery/stage-observation.ts": ["verify"],
  "src/git/commit-revision.ts": ["ledger", "audit"],
  "src/git/pinned-tree.ts": ["ledger", "audit"],
  "src/git/prospective-merge.ts": ["ship"],
  "src/shared/fs-safe.ts": ["ledger", "audit", "ui"],
  "src/shared/darwin-syscalls.ts": ["ledger", "audit"],
  "src/bin": ["cli"],
  "src/apply": ["apply"],
  "src/git": ["git"],
  "src/rt": ["rt"],
  core: ["upgrade", "workbench"],

  // These query contracts cross domain boundaries. Map both ends of the migration
  // so a caller edit, removed source, or standalone query change selects the same witnesses.
  "src/ledger/ui-queries": ["ui"],
  "src/ui/instances.ts": ["ledger", "audit"],
  "src/ui/projections/closed-task.ts": ["ledger", "audit"],
  "src/ui/projections/evidence-history.ts": ["ledger", "audit"],
  "src/ui/projections/ledger-reader.ts": ["ledger", "audit"],
  "src/ui/projections/projection-cache.ts": ["ledger", "audit"],
  "src/ui/projections/projections.ts": ["ledger", "audit"],
  "src/ui/projections/task-attention.ts": ["ledger", "audit"],
  "src/ui/projections/task-gates.ts": ["ledger", "audit"],
  "src/ui/projections/task-projections.ts": ["ledger", "audit"],
  "src/ui/realtime/ledger-watcher.ts": ["ledger", "audit"],
  "src/ui/sessions/scope.ts": ["ledger", "audit"],
  "src/ledger/domain-queries/hook-tasks.ts": ["guard", "hooks"],
  "src/guard/child-task.ts": ["ledger", "audit"],
  "src/hooks/audit-refresh.ts": ["ledger", "audit", "guard", "hooks"],
  "src/hooks/memory-context.ts": ["ledger", "audit", "guard", "hooks"],
  "src/ledger/domain-queries/ship-history.ts": ["ship"],
  "src/ship/forge-ship.ts": ["ledger", "audit"],
  "src/ship/ship-execute.ts": ["ledger", "audit"],
  "src/ledger/domain-queries/sweep-ownership.ts": ["instance", "workbench"],
  "src/workbench-ops/wb-git-sweep.ts": ["ledger", "audit"],
  "src/workbench-ops/wb-git-sweep-plan.ts": ["ledger", "audit"],
  "src/ledger/domain-queries/verification-reuse.ts": ["verify"],
  "src/verify/receipts/verification-receipt-reuse.ts": ["ledger", "audit"],
  "src/ledger/history-queries": ["rt"],
  "src/rt/changes-ledger.ts": ["ledger", "audit"],
  "src/rt/changes-repo.ts": ["ledger", "audit"],

  // Retain the cross-domain witnesses of relocated ledger implementations and
  // compatibility entrypoints, including subprocess and bundle-input probes.
  "src/ledger/schema.ts": ["upgrade", "workbench"],
  "src/ledger/base/schema.ts": ["upgrade", "workbench"],
  "src/ledger/chain-check.ts": ["ui", "upgrade"],
  "src/ledger/base/chain-check.ts": ["ui", "upgrade"],
  "src/ledger/schema-version.ts": ["cli", "guard", "hooks", "ui", "upgrade"],
  "src/ledger/base/schema-version.ts": ["cli", "guard", "hooks", "ui", "upgrade"],
  "src/ledger/read-queries.ts": ["hooks", "instance", "ship", "ui", "upgrade", "verify", "workbench"],
  "src/ledger/base/read-queries.ts": ["hooks", "instance", "ship", "ui", "upgrade", "verify", "workbench"],
  "src/ledger/publication-lock.ts": ["shared", "ui"],
  "src/ledger/base/publication-lock.ts": ["shared", "ui"],
  "src/ledger/types.ts": ["cli", "guard", "hooks", "instance", "rt", "ship", "ui", "verify", "workbench"],
  "src/ledger/base/types.ts": [
    "cli",
    "guard",
    "hooks",
    "instance",
    "rt",
    "ship",
    "ui",
    "verify",
    "workbench",
  ],
  "src/ledger/transactions.ts": ["cli", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  "src/ledger/base/transactions.ts": ["cli", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  "src/ledger/checkout.ts": ["hooks", "ship", "ui"],
  "src/ledger/task-checkout": ["hooks", "ship", "ui"],
  "src/ledger/tasks.ts": ["cli", "guard", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  "src/ledger/task-lifecycle/tasks.ts": [
    "cli",
    "guard",
    "hooks",
    "instance",
    "ship",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/ledger/task-lifecycle/task-attachments.ts": [
    "cli",
    "instance",
    "ship",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/ledger/task-lifecycle/task-rules.ts": ["cli", "instance", "ship", "upgrade", "workbench"],
  "src/ledger/task-runs.ts": ["cli"],
  "src/ledger/task-lifecycle/task-runs.ts": ["cli"],
  "src/ledger/queries.ts": [
    "cli",
    "guard",
    "hooks",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/ledger/task-queries": [
    "cli",
    "guard",
    "hooks",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/ledger/session.ts": ["cli"],
  "src/ledger/base/session.ts": ["cli"],
  "src/ledger/evidence.ts": ["hooks", "verify"],
  "src/ledger/evidence": ["hooks", "verify"],
  "src/ledger/heavy-runs.ts": ["cli", "instance", "workbench"],
  "src/ledger/maintenance": ["cli", "instance", "workbench"],
  "src/ledger/absorb/child-delivery.ts": ["guard", "hooks", "ship"],
  "src/ledger/child-policy/child-delivery.ts": ["guard", "hooks", "ship"],
  "src/ledger/absorb/children.ts": ["cli", "instance", "ship", "ui", "upgrade"],
  "src/ledger/child-facts/children.ts": ["cli", "instance", "ship", "ui", "upgrade"],
  "src/ledger/advance/history.ts": ["ship", "ui"],
  "src/ledger/advancement-facts/history.ts": ["ship", "ui"],
  "src/ledger/advance/projection.ts": ["cli", "ship"],
  "src/ledger/advancement-facts/projection.ts": ["cli", "ship"],
  "src/ledger/delivery/pr.ts": ["hooks", "instance", "ship", "workbench"],
  "src/ledger/delivery-plan/pr.ts": ["hooks", "instance", "ship", "workbench"],
  "src/ledger/delivery/ship-actions.ts": ["cli", "ship"],
  "src/ledger/delivery-plan/ship-actions.ts": ["cli", "ship"],
  "src/ledger/delivery/delivery-stages.ts": ["ship"],
  "src/ledger/delivery-plan/delivery-stages.ts": ["ship"],
  "src/ledger/delivery/execution.ts": ["upgrade", "verify"],
  "src/ledger/delivery-checks/execution.ts": ["upgrade", "verify"],
  "src/ledger/delivery/release-inspection.ts": ["hooks", "ship", "upgrade"],
  "src/ledger/release-checks/release-inspection.ts": ["hooks", "ship", "upgrade"],
  "src/ledger/delivery-plan/handoff-queries.ts": ["hooks", "ship", "upgrade"],
  "src/ledger/delivery/fast-track.ts": ["cli", "guard", "hooks", "ship"],
  "src/ledger/delivery/fast-track-scope.ts": ["cli", "guard", "hooks", "ship"],
  "src/ledger/delivery/runbook.ts": ["cli", "guard", "hooks", "ship", "upgrade", "workbench"],
  "src/ledger/delivery/runbook-create.ts": ["cli", "guard", "hooks", "ship", "upgrade", "workbench"],
  "src/ledger/delivery/release.ts": ["cli", "ship", "upgrade"],
  "src/ledger/delivery/release-observation.ts": ["cli", "ship", "upgrade"],
  "src/ledger/review/risk-waivers-read.ts": ["cli", "guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review-facts/risk-waivers-read.ts": [
    "cli",
    "guard",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
  ],
  "src/ledger/review/baseline-waivers-read.ts": ["ui", "upgrade", "verify"],
  "src/ledger/review-facts/baseline-waivers-read.ts": ["ui", "upgrade", "verify"],
  "src/ledger/review/review-receipt.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review-facts/review-receipt.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/cost/usage.ts": ["ui", "upgrade"],
  "src/ledger/cost-facts/usage.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost-summary.ts": ["ui", "upgrade"],
  "src/ledger/archive-schema/cost-summary.ts": ["ui", "upgrade"],

  // Installed CLI and hook tests execute these implementations without importing
  // them. Keep these witnesses on both compatibility paths and relocated roots.
  "src/cli/ledger/commands-tasks.ts": [
    "guard",
    "hooks",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/cli/ledger/commands-task-queries.ts": [
    "guard",
    "hooks",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
    "workbench",
  ],
  "src/cli/ledger/commands-task-evidence.ts": [
    "guard",
    "hooks",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
  ],
  "src/cli/ledger/cli-queries.ts": ["guard", "hooks", "instance", "ship", "upgrade", "verify", "workbench"],
  "src/ledger/domain-queries/task-history.ts": ["cli", "instance", "upgrade"],
  "src/ledger/memory": ["cli", "hooks", "instance"],
  "src/ledger/base/memory-events.ts": ["cli", "hooks", "instance"],
  "src/ledger/base/text.ts": ["cli", "hooks", "instance"],
  "src/ledger/review/review-policy.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review-facts/review-policy.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review/review-range.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review-facts/review-range.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review/review-readiness.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/review-evaluation/review-readiness.ts": [
    "guard",
    "instance",
    "ship",
    "ui",
    "upgrade",
    "verify",
  ],
  "src/ledger/advance/native-review.ts": ["ship", "upgrade"],
  "src/ledger/readiness/advancement-native-review.ts": ["ship", "upgrade"],
  "src/ledger/advance/proof.ts": ["ship", "ui"],
  "src/ledger/readiness/advancement-proof.ts": ["ship", "ui"],
  "src/ledger/advance/receipts.ts": ["ship", "ui"],
  "src/ledger/readiness/advancement-receipts.ts": ["ship", "ui"],
  "src/ledger/advance/readiness.ts": ["ship", "ui"],
  "src/ledger/readiness/advancements.ts": ["ship", "ui"],
  "src/ledger/readiness/head-progress.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/delivery-checks/head-progress.ts": ["guard", "instance", "ship", "ui", "upgrade", "verify"],
  "src/ledger/absorb/absorb-required-evidence.ts": ["ship", "ui", "instance"],
  "src/ledger/readiness/absorb-required-evidence.ts": ["ship", "ui", "instance"],
  "src/ledger/absorb/absorb-evidence-bindings.ts": ["instance", "ui"],
  "src/ledger/absorb-facts/absorb-evidence-bindings.ts": ["instance", "ui"],
  "src/ledger/absorb/absorb-review-graph.ts": ["instance", "ui"],
  "src/ledger/absorb-facts/absorb-review-graph.ts": ["instance", "ui"],
  "src/ledger/absorb/absorb-review-sources.ts": ["instance", "ui"],
  "src/ledger/absorb-facts/absorb-review-sources.ts": ["instance", "ui"],
  "src/ledger/absorb/absorb-verification.ts": ["instance", "ui"],
  "src/ledger/absorb-facts/absorb-verification.ts": ["instance", "ui"],
  "src/ledger/absorb/absorb-evidence-records.ts": ["instance", "ui"],
  "src/ledger/child-facts/absorb-evidence-records.ts": ["instance", "ui"],
  "src/ledger/absorb/child-attachments.ts": ["instance", "ui"],
  "src/ledger/child-facts/child-attachments.ts": ["instance", "ui"],
  "src/ledger/absorb/child-history.ts": ["instance", "ui"],
  "src/ledger/child-facts/child-history.ts": ["instance", "ui"],
  "src/ledger/archive/summary.ts": ["ui", "upgrade"],
  "src/ledger/archive-schema": ["ui", "upgrade"],
  "src/ledger/archive/summary-evidence.ts": ["ui", "upgrade"],
  "src/ledger/archive-facts/summary-evidence.ts": ["ui", "upgrade"],
  "src/ledger/archive/runtime-query.ts": ["ui", "upgrade"],
  "src/ledger/trace": ["ui", "upgrade"],
  "src/ledger/archive/trace.ts": ["ui", "upgrade"],
  "src/ledger/archive/trace-output.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost-metrics.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost-rollup.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost-overlap.ts": ["ui", "upgrade"],
  "src/ledger/cost/cost-report.ts": ["ui", "upgrade"],

  // Standalone shell, Git and configuration implementations have runtime consumers.
  "src/command-analysis/shell-ast.ts": ["cli", "guard", "hooks"],
  "src/command-analysis/shell-ast-invocation.ts": ["cli", "guard", "hooks"],
  "src/command-analysis/shell-ast-scope.ts": ["cli", "guard", "hooks"],
  "src/ui/http/readonly-git.ts": ["git"],
  "src/git/git.ts": ["ui"],
  "src/git/read-policy.ts": ["ui"],
  "src/git/read-inputs.ts": ["ui"],
  "src/git/read-worktree-inputs.ts": ["ui"],
  "src/git/read-changes.ts": ["ui"],
  "src/workbench-ops/doctor.ts": ["cli", "hooks", "rt", "upgrade"],
  "src/workbench-ops/doctor-skills.ts": ["cli", "hooks", "upgrade"],
  "src/workbench-ops/doctor-hooks-trust.ts": ["cli", "hooks", "upgrade"],
  "src/workbench/config.ts": [
    "apply",
    "cli",
    "guard",
    "hooks",
    "ledger",
    "audit",
    "rt",
    "ship",
    "ui",
    "upgrade",
    "verify",
  ],
  "src/workbench/models-config.ts": ["audit", "cli", "ledger", "ui", "upgrade"],
  "src/workbench/ship-policy.ts": ["cli", "ledger", "audit", "ui", "ship"],
  "src/rollout/rollout-files.ts": ["ui", "upgrade"],
  "src/rollout/rollout-record-reader.ts": ["ui", "upgrade"],
  "scripts/check-structure.ts": ["workbench"],
};

const sourceFiles = new Bun.Glob("{src,scripts,tests,ui}/**/*.{ts,tsx}");
// Match the file discovery pattern used by scripts/test-all.ts.
const testFiles = new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}");
const moduleExtensions = [".tsx", ".ts", ".jsx", ".js", ".mts", ".mjs", ".cts", ".cjs", ".json"];
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type ChangeInput = { paths: string[]; base?: string };
type Selection = { files: string[] } | { fullSuite: string };
type Options = { base?: string; head?: string; changedFile?: string[] };

function normalizePath(path: string) {
  const normalized = path.startsWith("./") ? path.slice(2) : path;
  if (
    isAbsolute(normalized) ||
    /[\n\0]/.test(normalized) ||
    normalized.split("/").some((part) => !part || part === "." || part === "..") ||
    Buffer.from(normalized).toString("utf8") !== normalized
  )
    throw new Error("Expected a repository-relative POSIX path representable on one UTF-8 line");
  return normalized;
}

function appendChangedFile(path: string, paths: string[] = []) {
  try {
    return [...paths, normalizePath(path)];
  } catch (error) {
    throw new InvalidArgumentError(message(error));
  }
}

function parseSha(value: string) {
  if (!/^[0-9a-f]{4,64}$/i.test(value)) throw new InvalidArgumentError("Expected a Git commit SHA");
  return value.toLowerCase();
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function gitBytes(root: string, args: string[], failure: string) {
  const { argv, env } = offlineGitInvocation(root, args);
  let bytes: Uint8Array = new Uint8Array();
  const result = runProcess(argv, {
    env,
    maxBuffer: 32 * 1024 * 1024,
    onOutput: (stdout) => {
      bytes = stdout;
    },
  });
  if (result.code !== 0) throw new Error(failure);
  return bytes;
}

function resolveCommit(root: string, ref: string, failure: string) {
  const result = utf8.decode(
    gitBytes(root, ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"], failure),
  );
  const oid = result.slice(0, -1);
  if (!result.endsWith("\n") || !isOid(oid) || (ref !== "HEAD" && !oid.startsWith(ref)))
    throw new Error(failure);
  return oid;
}

/** Resolve the explicit candidate and reject a checkout whose contents do not match it. */
function requireCandidate(root: string, requested: string) {
  const head = resolveCommit(root, requested, "Cannot resolve the requested --head commit locally");
  const current = resolveCommit(root, "HEAD", "Cannot resolve checkout HEAD");
  const dirty = gitBytes(
    root,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
    "Cannot confirm a clean candidate checkout",
  ).length;
  if (head !== current || dirty)
    throw new Error(
      "--head must identify the current clean checkout. Use --changed-file for working tree changes",
    );
  return head;
}

/** Read the Core manifest exactly as supplied, preserving path identity including whitespace. */
function manifestChanges(env: NodeJS.ProcessEnv): ChangeInput {
  const manifest = env.FORGE_VERIFY_CHANGED_FILES_FILE;
  if (!manifest) throw new Error("no change source (FORGE_VERIFY_CHANGED_FILES_FILE is missing)");
  let text: string;
  try {
    text = utf8.decode(readFileSync(manifest));
  } catch {
    throw new Error("cannot read FORGE_VERIFY_CHANGED_FILES_FILE as UTF-8");
  }
  if (!text) return { paths: [] };
  if (!text.endsWith("\n")) throw new Error("FORGE_VERIFY_CHANGED_FILES_FILE is missing its final LF");
  const paths = text
    .slice(0, -1)
    .split("\n")
    .map((path) => {
      if (normalizePath(path) !== path)
        throw new Error("FORGE_VERIFY_CHANGED_FILES_FILE has a noncanonical path");
      return path;
    });
  return { paths, base: env.FORGE_VERIFY_BASE_SHA };
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("manifest must contain an object");
  return value as Record<string, unknown>;
}

function withoutVersion(value: Record<string, unknown>) {
  const { version, ...rest } = value;
  if (typeof version !== "string") throw new Error("manifest must contain a version");
  return rest;
}

/** Compare relevant structures using only the manifest's actual release version as the exception. */
function manifestStructure(file: string, bytes: Uint8Array) {
  const text = utf8.decode(bytes);
  if (file === "package.json") return withoutVersion(record(JSON.parse(text)));
  const manifest = record(Bun.TOML.parse(text));
  return Object.hasOwn(manifest, "kit")
    ? { ...manifest, kit: withoutVersion(record(manifest.kit)) }
    : withoutVersion(manifest);
}

function fullSuiteReason(root: string, changed: Set<string>, base?: string) {
  for (const path of changed) {
    if (fullSuitePaths.has(path)) return path + " changed";
  }
  for (const path of ["package.json", "kit.toml"]) {
    if (!changed.has(path)) continue;
    if (!base || !isOid(base)) return "no trusted baseline for " + path;
    try {
      const blob = gitBytes(root, ["cat-file", "blob", base + ":" + path], "baseline blob unavailable");
      const before = manifestStructure(path, blob);
      const after = manifestStructure(path, readFileSync(join(root, path)));
      if (!isDeepStrictEqual(before, after)) return path + " changed beyond its version";
    } catch {
      return "cannot compare baseline and candidate " + path;
    }
  }
}

function inDirectory(file: string, directory: string) {
  return file === directory || file.startsWith(directory + "/");
}

/** Treat a removed path as an available resolution candidate for the previous checkout. */
function missingPaths(root: string, changed: Set<string>) {
  const missing = new Set<string>();
  for (const path of changed) {
    try {
      lstatSync(join(root, path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      missing.add(path);
    }
  }
  return missing;
}

function moduleTargets(root: string, file: string, specifier: string, missing: Set<string>) {
  if (!/^\.{1,2}(?:\/|$)/.test(specifier)) return [];
  const target = posix.normalize(posix.join(posix.dirname(file), specifier));
  if (target === ".." || target.startsWith("../")) return [];

  const paths = new Set<string>();
  try {
    const resolved = relative(root, Bun.resolveSync(specifier, dirname(join(root, file))));
    if (!isAbsolute(resolved) && resolved !== ".." && !resolved.startsWith("../")) paths.add(resolved);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ERR_MODULE_NOT_FOUND" && code !== "MODULE_NOT_FOUND") throw error;
  }

  if (missing.size) {
    const oldCandidates = [target];
    for (const extension of moduleExtensions) {
      oldCandidates.push(target + extension, posix.join(target, "index" + extension));
    }
    if (target.endsWith(".js")) oldCandidates.push(target.slice(0, -3) + ".ts", target.slice(0, -3) + ".tsx");
    for (const old of oldCandidates) {
      if (missing.has(old)) paths.add(old);
    }
  }
  return paths;
}

/** Build reverse edges once from candidate sources, then visit all changed roots and their dependents. */
function addStaticDependents(root: string, changed: Set<string>, tests: Set<string>, selected: Set<string>) {
  const missing = missingPaths(root, changed);
  const ts = new Bun.Transpiler({ loader: "ts" });
  const tsx = new Bun.Transpiler({ loader: "tsx" });
  const reverse = new Map<string, Set<string>>();
  for (const file of sourceFiles.scanSync({ cwd: root, dot: true })) {
    try {
      const source = utf8.decode(readFileSync(join(root, file)));
      const imports = (file.endsWith(".tsx") ? tsx : ts).scanImports(source);
      for (const entry of imports) {
        if (entry.kind !== "import-statement") continue;
        for (const target of moduleTargets(root, file, entry.path, missing)) {
          const importers = reverse.get(target) ?? new Set<string>();
          importers.add(file);
          reverse.set(target, importers);
        }
      }
    } catch (error) {
      throw new Error("cannot analyze static imports of " + JSON.stringify(file), { cause: error });
    }
  }

  const visited = new Set(changed);
  for (const file of visited) {
    if (tests.has(file)) selected.add(file);
    for (const importer of reverse.get(file) ?? []) visited.add(importer);
  }
}

/** Select with full-suite conditions taking priority over direct, mapped and transitive matches. */
export function selectAffectedTests(checkout: string, input: ChangeInput): Selection {
  const changed = new Set(input.paths);
  if (!changed.size) return { files: [] };
  try {
    const root = realpathSync(checkout);
    const fullSuite = fullSuiteReason(root, changed, input.base);
    if (fullSuite) return { fullSuite };

    const directories = new Set<string>();
    for (const [source, domains] of Object.entries(testDomains)) {
      if ([...changed].some((path) => inDirectory(path, source))) {
        for (const domain of domains) directories.add("tests/" + domain);
      }
    }
    const tests = new Set(testFiles.scanSync(root));
    const selected = new Set(
      [...tests].filter(
        (file) => changed.has(file) || [...directories].some((directory) => inDirectory(file, directory)),
      ),
    );
    if (selected.size < tests.size) addStaticDependents(root, changed, tests, selected);
    return { files: [...selected].sort() };
  } catch (error) {
    return { fullSuite: message(error) };
  }
}

async function runTestAll(root: string, files: string[]) {
  const child = Bun.spawn([process.execPath, "scripts/test-all.ts", ...files], {
    cwd: root,
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  });
  const terminate = () => child.kill("SIGTERM");
  const interrupt = () => child.kill("SIGINT");
  process.on("SIGTERM", terminate);
  process.on("SIGINT", interrupt);
  try {
    return await child.exited;
  } finally {
    process.off("SIGTERM", terminate);
    process.off("SIGINT", interrupt);
  }
}

/** Prevent Commander from consuming a following option as a required value. */
function rejectMissingOptionValues(command: Command, args: string[]) {
  const requiredOptions = command.options.filter((option) => option.required);
  for (let index = 0; index < args.length; index++) {
    const flag = args[index];
    if (flag === "--") break;
    const option = requiredOptions.find(({ long }) => long === flag);
    if (!option) continue;
    const value = args[++index];
    if (
      value === undefined ||
      value === "--" ||
      value === "--help" ||
      value === "-h" ||
      requiredOptions.some(({ long }) => long === value.split("=", 1)[0])
    ) {
      command.error(`error: option '${option.flags}' argument missing`);
    }
  }
}

async function main() {
  const command = new Command()
    .name("test:affected")
    .description("Run tests affected by changed repository files.")
    .option("--base <sha>", "baseline commit SHA", parseSha)
    .option("--head <sha>", "candidate commit SHA", parseSha)
    .option("--changed-file <path>", "changed repository-relative path (repeatable)", appendChangedFile)
    .allowExcessArguments(false)
    .addHelpText(
      "after",
      "\nUse --base and --head together. --head must match the current HEAD, and Git status must be clean " +
        "(including untracked files and submodule changes). If this check fails, the command exits with status 1 " +
        "before running any tests or falling back to test:all.\n" +
        "For working tree changes, repeat --changed-file and pass both paths for renames. " +
        "For a path matching an option, use --changed-file=--base or --changed-file ./--base.\n",
    );
  const args = process.argv.slice(2);
  rejectMissingOptionValues(command, args);
  command.parse(args, { from: "user" });
  const { base, head, changedFile } = command.opts<Options>();
  if ((base === undefined) !== (head === undefined))
    command.error("--base and --head must be provided together");
  if (changedFile && base) command.error("--changed-file cannot be combined with --base and --head");

  const root = realpathSync(resolve(import.meta.dir, ".."));
  const candidate = head ? requireCandidate(root, head) : undefined;
  let selection: Selection;
  try {
    let input: ChangeInput;
    if (base && candidate) {
      const oid = resolveCommit(root, base, "cannot resolve the requested --base commit locally");
      input = { base: oid, paths: readChangedCommitPaths(root, oid, candidate) };
    } else {
      input = changedFile ? { paths: changedFile } : manifestChanges(process.env);
    }
    selection = selectAffectedTests(root, input);
  } catch (error) {
    selection = { fullSuite: message(error) };
  }

  if ("fullSuite" in selection) {
    console.error("test:affected: " + selection.fullSuite + "; running test:all");
    return runTestAll(root, []);
  }
  if (!selection.files.length) {
    console.log("0 affected test files");
    return 0;
  }
  return runTestAll(root, selection.files);
}

if (import.meta.main) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error("test:affected: " + message(error));
    process.exitCode = 1;
  }
}
