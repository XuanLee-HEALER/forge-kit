import { existsSync } from "../shared/read-observer";
import { dirname, join } from "node:path";
import type { resolveInstanceSettings } from "./instance";
import { hash, type InstallLock } from "../assets/managed-assets";
import {
  CORE_SKILLS,
  checkLocalSkillSource,
  checkSkillBinding,
  planSkill,
  readCoreSkill,
  skillDocument,
} from "../assets/skills";

export interface DoctorIssue {
  level: "error" | "warn";
  check: string;
  message: string;
}
/** Compare installed skill projections against their expected sources and append diagnostics. */
export function inspectSkillSources(
  root: string,
  lock: InstallLock,
  effective: ReturnType<typeof resolveInstanceSettings>,
  issues: DoctorIssue[],
) {
  const release =
    typeof lock.kit_root === "string" && existsSync(join(lock.kit_root, "kit.toml"))
      ? lock.kit_root
      : undefined;
  const managed = lock.managed_files ?? {};
  const skillLock = { ...lock, managed_files: managed };
  const warn = (message: string) => issues.push({ level: "warn", check: "skills", message });
  const error = (message: string) => issues.push({ level: "error", check: "skills", message });
  if (!release)
    warn(
      "Forge release source unavailable; cannot reassemble skills for source verification. Installed files were checked against kit-lock.json.",
    );

  for (const id of CORE_SKILLS) {
    const source = effective.skillSources.get(id);
    const document = skillDocument(id);
    const directory = dirname(document);
    const locked = lock.skill_customizations?.[id];
    try {
      checkSkillBinding(id, skillLock, source);
    } catch (problem) {
      error((problem as Error).message);
    }
    for (const [rel, digest] of Object.entries(locked?.resources ?? {})) {
      if (managed[directory + "/" + rel] !== digest)
        error(
          `skill_customizations.${id} disagrees with the installed manifest for ${rel}; restore the matching kit-lock.json`,
        );
    }
    // The first core triage projection arrived in v0.6.3.
    if (
      id === "triage" &&
      !source &&
      !Object.hasOwn(managed, document) &&
      /^(?:0\.5\.\d+|0\.6\.[0-2])$/.test(lock.kit_version)
    )
      continue;

    let core: ReturnType<typeof readCoreSkill> | undefined;
    if (release) {
      try {
        core = readCoreSkill(release, id);
      } catch (problem) {
        warn(`Cannot reassemble skill "${id}" from the release source. ${(problem as Error).message}`);
      }
    }
    if (!Object.hasOwn(managed, document))
      error(`Missing ${document} in kit-lock.json; restore the matching lock or run forge sync`);
    try {
      if (!core) {
        if (source) checkLocalSkillSource(root, id, source, skillLock);
        continue;
      }
      const plan = planSkill(root, id, core, source);
      const expected = plan.customization;
      const changedFiles = [...plan.files]
        .filter(([rel, file]) => managed[join(directory, rel)] !== hash(file.bytes))
        .map(([rel]) => rel);
      const metadataChanged =
        locked &&
        expected &&
        ((locked.core_base_sha256 !== undefined && locked.core_base_sha256 !== expected.core_base_sha256) ||
          locked.supplement_body_sha256 !== expected.supplement_body_sha256 ||
          Object.keys(locked.resources ?? {}).length !== Object.keys(expected.resources).length ||
          Object.entries(expected.resources).some(([rel, digest]) => locked.resources?.[rel] !== digest));
      if (metadataChanged || changedFiles.length) {
        const files = changedFiles.join(", ");
        (source ? error : warn)(
          `Skill "${id}" sources differ from the installed projection${files ? ` (${files})` : ""}; run forge sync`,
        );
      }
    } catch (problem) {
      error(`Cannot reassemble skill "${id}". ${(problem as Error).message}; then run forge sync`);
    }
  }
}
