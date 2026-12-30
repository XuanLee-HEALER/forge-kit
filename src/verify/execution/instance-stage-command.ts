import { localPath } from "../../shared/local-files";
import { enterVerificationScope } from "../isolation/verification-scope";
import type { Action, Stage } from "../../workbench/instance-actions";
import type { Effective } from "../../workbench/instance-config";
import { verificationStageCwd, type VerificationEnvironment } from "../../workbench/instance-verification";
import {
  verificationFileVersion,
  sameVerificationFile,
  type FileVersion,
} from "../../verification-runtime/execution/verification-launch";
import type { VerificationSelection } from "../../verification-contracts/stage-selection";

export interface VerificationStageInputs {
  baseSha: string;
  changedFilesFile: string;
  changedFilesSha256: string;
  witness: FileVersion;
}

/** Bind the canonical selection to the recorded private file when it is created. */
export function bindVerificationStageInputs(
  selection: VerificationSelection,
  file: string,
): VerificationStageInputs {
  const witness = verificationFileVersion(file);
  const inputs = {
    baseSha: selection.base_sha,
    changedFilesFile: file,
    changedFilesSha256: selection.changed_files_sha256,
    witness,
  };
  recheckVerificationManifest(inputs, selection);
  return inputs;
}

/** Verify the actual manifest consumed by a configured stage. */
export function recheckVerificationManifest(
  inputs: VerificationStageInputs,
  selection?: VerificationSelection,
) {
  if (
    (selection &&
      (inputs.baseSha !== selection.base_sha ||
        inputs.changedFilesSha256 !== selection.changed_files_sha256)) ||
    inputs.witness.sha256 !== inputs.changedFilesSha256 ||
    !sameVerificationFile(inputs.witness, verificationFileVersion(inputs.changedFilesFile))
  )
    throw new Error("Verification changed-file manifest changed during this run");
}

interface StageContext {
  checkout: string;
  head: string;
  task?: string;
  repo: string;
  env: NodeJS.ProcessEnv;
  environment: VerificationEnvironment;
  stageInputs?: VerificationStageInputs;
  staticObservation?: boolean;
}

/** Construct the exact stage invocation for both the verification preflight and stage runner. */
export function instanceStageCommand(
  root: string,
  id: string,
  config: {
    repos: string[];
    actions: ReadonlyMap<string, Effective<Action>>;
    stages: ReadonlyMap<string, Effective<Stage>>;
  },
  verification?: StageContext,
  standalone?: { directory: string; environment?: VerificationEnvironment },
) {
  const stage = config.stages.get(id)!;
  if (verification?.stageInputs) recheckVerificationManifest(verification.stageInputs);
  const action = config.actions.get(stage.value.action)!.value;
  const environment = verification?.environment ?? standalone?.environment;
  const scopes = verification?.staticObservation
    ? undefined
    : enterVerificationScope(
        root,
        { stage: id, task: verification?.task, head: verification?.head },
        verification?.env,
      );
  return {
    argv: [...action.argv, ...stage.value.options],
    cwd: verification
      ? verificationStageCwd(root, verification.repo, verification.checkout, action.cwd, config.repos)
      : (standalone?.directory ?? localPath(root, action.cwd)),
    env: {
      PATH: process.env.PATH,
      LANG: process.env.LANG,
      ...verification?.env,
      FORGE_VERIFICATION_SCOPES: scopes,
      FORGE_ACTIVE_STAGE: id,
      ...(environment && { FORGE_VERIFY_ENVIRONMENT: environment }),
      ...(verification && {
        FORGE_VERIFY_HEAD: verification.head,
        FORGE_VERIFY_CHECKOUT: verification.checkout,
        FORGE_VERIFY_SHA: verification.head,
        ...(verification.stageInputs && {
          FORGE_VERIFY_BASE_SHA: verification.stageInputs.baseSha,
          FORGE_VERIFY_CHANGED_FILES_FILE: verification.stageInputs.changedFilesFile,
        }),
      }),
    },
  };
}
