import type { IsolatedTreeEntry } from "../../git/pinned-tree";
import { checkoutEnvironment } from "../../git/git";
import { executionSnapshot } from "../../ledger/delivery-checks/execution";
import type { LedgerReader, TaskReadAccess } from "../../ledger/base/types";
import {
  resolveVerificationForRepo,
  resolveVerificationInstance,
  verificationDirectory,
  type VerificationEnvironment,
} from "../../workbench/instance";
import { installedInstance } from "../../workflow/workflow-config";
import { verificationSelection } from "../../verification-runtime/execution/verification-selection";
import type { VerificationSelection } from "../../verification-contracts/stage-selection";
import type { FullVerificationMeta } from "../../verification-contracts/verification-receipt";
import { checkForbiddenPaths, checkForbiddenTree } from "./forbidden-paths";
import { bindPhaseVerification, type PhaseVerificationBinding } from "./verification-phase";

export interface VerifyOptions {
  task?: string;
  repo?: string;
  cwd?: string;
  mode?: string;
  replace?: boolean;
  offline?: boolean;
  isolated?: boolean;
  fixtureEnv?: string[];
  kind?: string;
  stage?: string[];
  profile?: string;
  narrowStage?: string[];
  noReuse?: boolean;
}

type Config = ReturnType<typeof resolveVerificationInstance>;
type Settings = ReturnType<typeof resolveVerificationForRepo>;
type Snapshot = ReturnType<typeof executionSnapshot>;

/** Resolve the selected repository and profile, including the optional targeted-command configuration. */
export function verificationConfiguration(
  root: string,
  repo: string,
  profile: string | undefined,
): {
  config: Config;
  settings: Settings;
};
export function verificationConfiguration(
  root: string,
  repo: string,
  profile: string | undefined,
  targeted: boolean,
): {
  config: Config | undefined;
  settings: Settings | undefined;
};
export function verificationConfiguration(
  root: string,
  repo: string,
  profile: string | undefined,
  targeted = false,
) {
  const config = targeted ? installedInstance(root, true) : resolveVerificationInstance(root);
  return { config, settings: config && resolveVerificationForRepo(config, repo, profile) };
}

/** Select the candidate; a plan may retain a checkout failure as its static diagnostic. */
export function verificationSnapshot(
  root: string,
  ledger: LedgerReader,
  values: VerifyOptions,
  observePlanBlock?: (error: unknown) => void,
) {
  return executionSnapshot(
    ledger,
    values,
    observePlanBlock
      ? undefined
      : (repo, dir) => {
          // Preserve the worktree forbidden-path diagnostic before reporting dirty status.
          if (values.isolated) return;
          const { settings } = verificationConfiguration(
            root,
            repo,
            values.profile,
            values.kind !== undefined,
          );
          if (settings?.environment !== "isolated") checkForbiddenPaths(dir, settings?.forbidden_paths ?? []);
        },
    observePlanBlock,
  );
}

/** Bind a requested phase before full-scope and stage selection decisions. */
export function verificationPhase(
  ledger: TaskReadAccess,
  snap: Snapshot,
  config: Config | undefined,
  stages: string[],
  values: VerifyOptions,
) {
  return values.stage && config
    ? bindPhaseVerification(ledger, snap, config, stages, values.stage)
    : undefined;
}

/** Apply the CLI isolation override to the selected profile's configured environment. */
export function verificationEnvironment(values: VerifyOptions, settings?: Settings): VerificationEnvironment {
  return values.isolated ? "isolated" : (settings?.environment ?? "worktree");
}

/** Select preparation actions only when using isolation. */
export function verificationPreparationActions(environment: VerificationEnvironment, settings?: Settings) {
  return environment === "isolated" ? (settings?.prepare ?? []) : [];
}

/** Construct the manifest once, bound to the selected candidate and phase. */
export function verificationManifest(
  root: string,
  snap: Snapshot,
  config: Config,
  settings: Settings,
  environment: VerificationEnvironment,
  phaseBinding?: PhaseVerificationBinding,
) {
  return verificationSelection(
    snap.dir,
    phaseBinding?.base_sha ?? snap.base,
    snap.head,
    config,
    settings.stages,
    phaseBinding?.requested_stages,
    { root, repo: snap.repo, settings, environment },
  );
}

/** A plan observes the immutable tree; execution checks its actual checkout paths. */
export function verificationForbiddenPaths(
  dir: string,
  patterns: readonly string[],
  pinned?: { head: string; tree?: ReadonlyMap<string, IsolatedTreeEntry> },
) {
  if (pinned) checkForbiddenTree(dir, pinned.head, patterns, pinned.tree?.keys());
  else checkForbiddenPaths(dir, patterns);
}

/** Inherited environment shared by static command observation and actual execution bindings. */
export function verificationBaseEnvironment(environment: VerificationEnvironment): NodeJS.ProcessEnv {
  return environment === "isolated"
    ? { PATH: process.env.PATH, LANG: process.env.LANG }
    : checkoutEnvironment();
}

/** Check the selected commit's directory modes before binding static isolated commands. */
export function checkPinnedVerificationDirectories(
  root: string,
  snap: Snapshot,
  config: Config,
  prepare: string[],
  stages: string[],
  tree: ReadonlyMap<string, IsolatedTreeEntry>,
) {
  const commands = [...prepare, ...stages.map((id) => config.stages.get(id)!.value.action)];
  for (const id of new Set(commands)) {
    const action = config.actions.get(id)!.value;
    const dir = verificationDirectory(root, snap.repo, action.cwd, config.repos);
    if (dir.target === "checkout" && tree.get(dir.path)?.mode !== "040000")
      throw new Error("Verification cwd missing from the selected commit: " + action.cwd);
  }
}

interface VerificationMetadata {
  selection?: VerificationSelection;
  profile?: string;
  fullScope?: { verification_scope: "full" };
  phaseBinding?: PhaseVerificationBinding;
  environment?: VerificationEnvironment;
  policyDigest?: string;
  offline: boolean;
  fixtureDigests?: Record<string, string>;
}

/** Build the evidence inputs from the same selected manifest and execution observations. */
export function verificationMetadata(data: VerificationMetadata): FullVerificationMeta {
  return {
    ...data.selection,
    ...(data.profile !== undefined && { verification_profile: data.profile }),
    ...data.fullScope,
    ...data.phaseBinding,
    environment: data.environment,
    policy_sha256: data.policyDigest,
    offline: data.offline,
    fixture_sha256: data.fixtureDigests,
  };
}
