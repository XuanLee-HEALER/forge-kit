import { constants } from "node:fs";
import { accessSync, statSync } from "../shared/read-observer";
import { join } from "node:path";
import {
  isProjectVerification,
  localPath,
  resolveVerificationForRepo,
  verificationDirectory,
  type resolveInstanceSettings,
} from "./instance";
import type { DoctorIssue } from "./doctor-skills";

/** Report declared project inputs unavailable in existing registered checkouts, once per action and input. */
export function inspectVerificationInputs(
  root: string,
  effective: ReturnType<typeof resolveInstanceSettings>,
  issues: DoctorIssue[],
) {
  for (const repo of effective.repos) {
    const checkout = join(root, repo);
    if (!statSync(checkout, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (!statSync(join(checkout, ".git"), { throwIfNoEntry: false })) continue;
    const defaults = resolveVerificationForRepo(effective, repo);
    const plans = [
      defaults,
      ...Object.keys(defaults.profiles).map((profile) =>
        resolveVerificationForRepo(effective, repo, profile),
      ),
    ];
    const actionIds = new Set<string>();
    for (const plan of plans) {
      for (const id of plan.prepare) actionIds.add(id);
      for (const id of plan.stages) actionIds.add(effective.stages.get(id)!.value.action);
    }
    for (const id of actionIds) {
      const action = effective.actions.get(id)!.value;
      if (!action.inputs?.length || !isProjectVerification(action, effective.repos)) continue;
      const directory = verificationDirectory(root, repo, action.cwd, effective.repos);
      if (directory.target !== "checkout") continue;
      for (const input of new Set(action.inputs)) {
        const path = join(directory.path, input);
        try {
          const file = localPath(checkout, path);
          const stat = statSync(file, { throwIfNoEntry: false });
          if (!stat?.isFile() || !(stat.mode & 0o444)) throw new Error("Missing or unreadable file");
          accessSync(file, constants.R_OK);
        } catch {
          issues.push({
            level: "warn",
            check: "verification",
            message: `Repository "${repo}" action "${id}": Missing verification file or unreadable input: ${path}`,
          });
        }
      }
    }
  }
}
