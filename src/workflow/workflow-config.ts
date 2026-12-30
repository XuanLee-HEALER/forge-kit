import { sha256Hex } from "../shared/hash";
import { existsSync, realpathSync } from "../shared/read-observer";
import { join } from "node:path";
import {
  localPath,
  resolveInstance,
  resolveVerificationInstance,
  resolveVerificationForRepo,
  verificationDirectory,
  type VerificationEnvironment,
} from "../workbench/instance";
import { parseYamlFile } from "../workbench/config";
import { failureParserPolicy } from "./failure-parser-policy";
import { bindFailureParser } from "../verification-runtime/failure-parser/failure-parser-execution";
import { defaultParserInputMb } from "../verification-runtime/failure-parser/failure-parser";
import { verificationActionBindings } from "./verification-action-bindings";
import { phaseStageClosure } from "../verification-contracts/stage-selection";

export function installedInstance(root: string, verificationProjection = false) {
  if (!existsSync(join(root, ".workbench/kit-lock.json"))) {
    const path = join(root, ".workbench/workbench.yaml");
    if (!existsSync(path) || !parseYamlFile<{ extensions?: unknown }>(path)?.extensions) return undefined;
  }
  return verificationProjection ? resolveVerificationInstance(root) : resolveInstance(root);
}

/** Identify the verification policy for one repository, candidate commit and execution environment. */
export function verificationPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  checkout = localPath(root, repo),
  profile?: string,
) {
  return calculateVerificationPolicy(
    root,
    repo,
    head,
    config,
    environment,
    checkout,
    undefined,
    false,
    profile,
  ).policy_sha256;
}

/**
 * Hash the ordered preparation and stages and bind their declared verification inputs.
 * Pin project files to the selected commit and hash instance files from disk. Bind missing
 * declared inputs explicitly so unselected actions do not prevent verification. The selected
 * execution plan independently requires every input. Derive stage-closure hashes from the same ordered entries.
 */
export function verificationPolicyProofs(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  checkout = localPath(root, repo),
  profile?: string,
) {
  return calculateVerificationPolicy(
    root,
    repo,
    head,
    config,
    environment,
    checkout,
    undefined,
    true,
    profile,
  );
}

/** Keep the original whole-policy sequence and derive incremental proofs only when requested. */
function calculateVerificationPolicy(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  checkout: string,
  bindings?: Map<string, ReturnType<typeof failureParserPolicy>>,
  includeIncremental = false,
  profile?: string,
) {
  root = realpathSync(root);
  const {
    environment: configuredEnvironment,
    prepare,
    prepare_timeout_ms,
    timeout_ms,
    forbidden_paths,
    max_parser_input_mb,
    fail_fast,
    stages,
  } = resolveVerificationForRepo(config, repo, profile);
  const digests = new Map<string, string>();
  const sequence = stages.map((id) => {
    const stage = config.stages.get(id)!;
    const action = config.actions.get(stage.value.action)!.value;
    const directory = verificationDirectory(root, repo, action.cwd, config.repos);
    const argv = [...action.argv, ...stage.value.options];
    const binding = verificationActionBindings(root, head, action, argv, directory, checkout, digests, true);
    // Stage-specific timeouts are bound here, default timeouts in options below.
    // The same entries bind dependency timeouts in each incremental closure.
    const entry = [id, stage.value, action, binding.policy];
    if (stage.value.failure_parser) {
      const parser = failureParserPolicy(
        root,
        repo,
        head,
        config,
        stage.value.failure_parser,
        checkout,
        digests,
      );
      bindings?.set(id, parser);
      return [...entry, parser.policy];
    }
    return entry;
  });
  const preparation = prepare.map((id) => {
    try {
      const action = config.actions.get(id)!.value;
      const directory = verificationDirectory(root, repo, action.cwd, config.repos);
      const binding = verificationActionBindings(
        root,
        head,
        action,
        action.argv,
        directory,
        checkout,
        digests,
        true,
      );
      return [id, action, binding.policy];
    } catch (error) {
      throw new Error(`Verification prepare action "${id}": ${(error as Error).message}`);
    }
  });
  const options = [configuredEnvironment, timeout_ms, prepare_timeout_ms, preparation];
  const extras = [
    ...(max_parser_input_mb === defaultParserInputMb ? [] : [{ max_parser_input_mb }]),
    ...(fail_fast ? [{ fail_fast }] : []),
    ...(forbidden_paths.length ? [{ forbidden_paths }] : []),
    ...(profile === undefined ? [] : [{ verification_profile: profile }]),
  ];
  const policy_sha256 = sha256Hex(JSON.stringify([environment, ...options, sequence, ...extras]));
  const incrementalPolicies = new Map<string, string>();
  if (includeIncremental) {
    const stageEntries = new Map(sequence.map((entry) => [entry[0], entry]));
    for (const id of stages) {
      const closure = phaseStageClosure(config, stages, [id]).map((stageId) => stageEntries.get(stageId)!);
      incrementalPolicies.set(
        id,
        sha256Hex(JSON.stringify(["forge.incremental-policy.v1", ...options, closure, ...extras])),
      );
    }
  }
  return { policy_sha256, incrementalPolicies };
}

/** Rebind the stage failure parser only while the recorded verification policy still matches. */
export function lockedFailureParser(
  root: string,
  repo: string,
  head: string,
  config: ReturnType<typeof resolveInstance>,
  environment: VerificationEnvironment,
  stageId: string,
  selectedDir: string,
  executionDir: string,
  expectedPolicySha256: string,
  profile?: string,
) {
  if (!config.stages.get(stageId)?.value.failure_parser) return undefined;
  const bindings = new Map<string, ReturnType<typeof failureParserPolicy>>();
  if (
    calculateVerificationPolicy(root, repo, head, config, environment, selectedDir, bindings, false, profile)
      .policy_sha256 !== expectedPolicySha256
  )
    throw new Error("Configured failure parser policy changed");
  const parser = bindings.get(stageId);
  if (!parser) throw new Error("Failure parser is outside the selected verification stages: " + stageId);
  return bindFailureParser(
    { root, repo, head, selectedDir, checkout: executionDir, environment, repos: config.repos },
    (observe) => parser.execution(executionDir, observe),
    parser.checkCommand,
  );
}
