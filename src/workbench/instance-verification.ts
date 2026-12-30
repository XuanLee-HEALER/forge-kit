import { statSync } from "../shared/read-observer";
import { normalize, relative } from "node:path";
import { localPath, relativePath } from "../shared/local-files";
import { defaultVerificationTimeout, defaultParserInputMb } from "./verification-defaults";
import { canonicalRepoPath } from "./config";
import { instanceId, known, record, str, strings, type Effective } from "./instance-config";

const maxParserInputMb = 64;

/** Decode the optional byte budget with a diagnostic specific to its declaration scope. */
function parserInputMb(value: unknown, path: string) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > maxParserInputMb)
    throw new Error(`${path}.max_parser_input_mb must be an integer from 1 to ${maxParserInputMb} MiB`);
  return value;
}

const reservedEvidence = new Set([
  "commit",
  "verify",
  "lint",
  "test",
  "build",
  "hurl",
  "review",
  "review_selection",
  "pr",
  "prod",
  "note",
]);
/** Validate the configured evidence IDs in order, excluding built-in kinds and duplicates. */
function requiredEvidence(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(path + " must be an array of evidence kinds");
  const seen = new Set<string>();
  return value.map((kind: unknown, index) => {
    const entry = `${path}[${index}]`;
    if (typeof kind !== "string" || !instanceId.test(kind))
      throw new Error(entry + " must be a valid evidence kind ID");
    if (reservedEvidence.has(kind)) throw new Error(`${entry}: reserved evidence kind "${kind}"`);
    if (seen.has(kind)) throw new Error(`${entry}: duplicate evidence kind "${kind}"`);
    seen.add(kind);
    return kind;
  });
}

/** Decode slash-separated repository globs using the supported wildcard grammar. */
function nonAdvanceableGlobs(value: unknown, path: string): string[] {
  if (!Array.isArray(value)) throw new Error(path + " must be an array of repository-relative globs");
  return value.map((glob: unknown, index) => repositoryGlob(glob, `${path}[${index}]`));
}

/** Validate a repository-relative glob and retain its declared spelling. */
export function repositoryGlob(glob: unknown, entry: string): string {
  if (typeof glob !== "string" || !glob || /[\s\u0000-\u001f\u007f]/.test(glob))
    throw new Error(entry + " must be a nonempty glob without whitespace or control characters");
  const segments = glob.replace(/^\.\//, "").split("/");
  if (
    /^[a-z]:/i.test(segments[0]) ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  )
    throw new Error(entry + " must remain within the repository");
  if (/[\\{}\[\]]|\*{3,}|[!@+?*]\(/.test(glob) || glob.startsWith("!"))
    throw new Error(entry + " has invalid glob syntax (supported wildcards: *, **, ?)");
  return glob;
}

export type VerificationEnvironment = "worktree" | "isolated";
interface VerificationSelection {
  prepare_timeout_ms: number;
  fail_fast: boolean;
  environment: VerificationEnvironment;
  prepare: string[];
  stages: string[];
  required_evidence: string[];
  non_advanceable_globs?: string[];
}
export interface VerificationProfile {
  stages: string[];
  environment?: VerificationEnvironment;
  prepare?: string[];
  fail_fast?: boolean;
  timeout_ms?: number;
  prepare_timeout_ms?: number;
}

interface VerificationPlans {
  profiles: Record<string, VerificationProfile>;
  required_profiles: string[];
  forbidden_paths: string[];
}
type ResolvedVerificationSelection = VerificationSelection &
  VerificationPlans & {
    max_parser_input_mb: number;
    timeout_ms: number;
  };

export interface VerificationSettings extends VerificationSelection, Partial<VerificationPlans> {
  max_parser_input_mb?: number;
  max_concurrent?: number;
  timeout_ms: number;
  failure_log_retention_days: number;
  repos: Record<string, Partial<ResolvedVerificationSelection>>;
}

/** Select each verification field from the repository override before falling back to instance defaults. */
export function resolveVerificationForRepo(
  config: { verification: Effective<VerificationSettings> },
  repo: string,
  profile?: string,
): ResolvedVerificationSelection {
  const global = config.verification.value;
  const override = Object.hasOwn(global.repos, repo) ? global.repos[repo] : undefined;
  const non_advanceable_globs = override?.non_advanceable_globs ?? global.non_advanceable_globs;
  const profiles: VerificationPlans["profiles"] = Object.assign(
    Object.create(null),
    global.profiles,
    override?.profiles,
  );
  const defaults: ResolvedVerificationSelection = {
    profiles,
    required_profiles: override?.required_profiles ?? global.required_profiles ?? [],
    forbidden_paths: override?.forbidden_paths ?? global.forbidden_paths ?? [],
    timeout_ms: override?.timeout_ms ?? global.timeout_ms,
    max_parser_input_mb: override?.max_parser_input_mb ?? global.max_parser_input_mb ?? defaultParserInputMb,
    prepare_timeout_ms: override?.prepare_timeout_ms ?? global.prepare_timeout_ms,
    fail_fast: override?.fail_fast ?? global.fail_fast ?? false,
    environment: override?.environment ?? global.environment ?? "worktree",
    prepare: override?.prepare ?? global.prepare ?? [],
    stages: override?.stages ?? global.stages ?? [],
    required_evidence: override?.required_evidence ?? global.required_evidence ?? [],
    ...(non_advanceable_globs && { non_advanceable_globs }),
  };
  if (profile === undefined) return defaults;
  if (!instanceId.test(profile)) throw new Error("Invalid verification profile name: " + profile);
  if (!Object.hasOwn(profiles, profile))
    throw new Error(`Unknown verification profile "${profile}" for repository "${repo}"`);
  return { ...defaults, ...profiles[profile] };
}

/** Resolve a stage override against its effective profile, repository and global selection. */
export function effectiveStageTimeout(stage: { timeout_ms?: number }, selection: { timeout_ms: number }) {
  return stage.timeout_ms ?? selection.timeout_ms;
}

/** Format the shared configuration diagnostic for a repo with no resolved stages. */
export function missingVerificationStages(repo: string) {
  return `No verification stages configured for repository "${repo}". Run $apply or configure extensions.verification.repos.${repo}.stages (or extensions.verification.stages) in .workbench/workbench.yaml.`;
}

// Configured paths use the workbench namespace. Only paths belonging to the
// target repository are projected into its isolated checkout.
export function verificationDirectory(root: string, repo: string, cwd: string, repos: string[]) {
  const owner = projectDirectory(cwd, [repo, ...repos]);
  if (owner === undefined) return { target: "instance", path: localPath(root, cwd) } as const;
  if (owner && owner !== repo) throw new Error("Verification cwd belongs to another repository: " + cwd);
  return { target: "checkout", path: owner ? relative(owner, normalize(cwd)) || "." : "." } as const;
}

// A repository path can exist only on the attached branch. Global discovery and
// sync must not inspect the instance checkout in place of the selected revision.
export function projectDirectory(cwd: string, repos: string[]): string | undefined {
  const path = relativePath(cwd);
  if (path === ".") return "";
  let owner: string | undefined;
  for (const repo of repos) {
    if (repo === ".") continue;
    if ((path === repo || path.startsWith(repo + "/")) && (!owner || repo.length > owner.length))
      owner = repo;
  }
  if (owner) return owner;
  if (repos.includes(".") && path !== ".workbench" && !path.startsWith(".workbench/")) return ".";
  return undefined;
}

/** Identify verification and preparation actions whose directory is bound to a repository revision. */
export function isProjectVerification(action: { purpose: string; cwd: string }, repos: string[]) {
  return (
    (action.purpose === "verify" || action.purpose === "prepare") &&
    projectDirectory(action.cwd, repos) !== undefined
  );
}

/** Resolve a stage directory against its own checkout or the instance, and require projected directories to exist. */
export function verificationStageCwd(
  root: string,
  repo: string,
  checkout: string,
  cwd: string,
  repos: string[],
) {
  const directory = verificationDirectory(root, repo, cwd, repos);
  if (directory.target === "instance") return directory.path;
  const mapped = localPath(checkout, directory.path);
  if (!statSync(mapped, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Verification cwd missing from the selected commit: " + cwd);
  return mapped;
}

/** Check section keys before any value validation in the verification and delivery sections. */
export function validateVerificationFields(v: Record<string, unknown>, verificationPath: string) {
  known(
    v,
    [
      "environment",
      "fail_fast",
      "prepare",
      "stages",
      "required_evidence",
      "non_advanceable_globs",
      "profiles",
      "required_profiles",
      "forbidden_paths",
      "timeout_ms",
      "prepare_timeout_ms",
      "failure_log_retention_days",
      "max_concurrent",
      "max_parser_input_mb",
      "repos",
    ],
    verificationPath,
  );
}

/** Decode repository overrides before defaults, preserving each configured sequence in order. */
export function decodeVerificationSettings(
  root: string,
  repos: string[],
  v: Record<string, unknown>,
  verificationPath: string,
  source: string,
  actions: ReadonlyMap<string, Effective<{ purpose: string }>>,
  stageRefs: (refs: string[], path: string) => string[],
): Effective<VerificationSettings> {
  /** Apply the configured bound while preserving the field-specific diagnostic. */
  function positiveInteger(
    field: string,
    fallback: number,
    max: number,
    source = v,
    path = verificationPath,
  ) {
    const value = source[field] === undefined ? fallback : source[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > max)
      throw new Error(path + "." + field + " must be a positive integer up to " + max);
    return value;
  }
  /** Validate the environment at the scope where it was declared. */
  function verificationEnvironment(value: unknown, path: string): VerificationEnvironment {
    if (value !== "worktree" && value !== "isolated") throw new Error(path + " must be worktree or isolated");
    return value;
  }
  /** Require an explicitly declared failure strategy to be boolean. */
  function failFast(value: unknown, path: string): boolean {
    if (typeof value !== "boolean") throw new Error(path + ".fail_fast must be a boolean");
    return value;
  }
  /** Resolve preparation IDs in input order, with an empty array as an explicit override. */
  function prepareRefs(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) throw new Error(path + " must be an array of prepare action IDs");
    return value.map((ref: unknown, index) => {
      const field = `${path}[${index}]`;
      const id = str(ref, field);
      const action = actions.get(id);
      if (!action) throw new Error(`${field} references unknown action ${id}; define it under actions`);
      if (action.value.purpose !== "prepare")
        throw new Error(
          `${field}: action ${id} has purpose ${action.value.purpose}; expected purpose prepare`,
        );
      return id;
    });
  }
  /** Decode a list of distinct IDs, allowing an explicit empty override. */
  function uniqueIds(value: unknown, path: string): string[] {
    if (!Array.isArray(value)) throw new Error(path + " must be an array of IDs");
    const seen = new Set<string>();
    return value.map((id: unknown, index) => {
      const field = `${path}[${index}]`;
      if (typeof id !== "string" || !instanceId.test(id)) throw new Error(field + " must be a valid ID");
      if (seen.has(id)) throw new Error(field + ": duplicate ID " + id);
      seen.add(id);
      return id;
    });
  }
  /** Decode complete named stage selections and their optional execution overrides. */
  function decodeProfiles(value: unknown, path: string): VerificationPlans["profiles"] {
    const profiles: VerificationPlans["profiles"] = Object.create(null);
    for (const [name, raw] of Object.entries(record(value, path))) {
      const field = path + "." + name;
      if (!instanceId.test(name)) throw new Error(field + " must have a valid profile ID");
      const profile = record(raw, field);
      known(
        profile,
        ["stages", "environment", "prepare", "fail_fast", "timeout_ms", "prepare_timeout_ms"],
        field,
      );
      const refs = uniqueIds(profile.stages, field + ".stages");
      if (!refs.length) throw new Error(field + ".stages must be a nonempty array");
      profiles[name] = {
        stages: stageRefs(refs, field + ".stages"),
        ...(Object.hasOwn(profile, "environment") && {
          environment: verificationEnvironment(profile.environment, field + ".environment"),
        }),
        ...(Object.hasOwn(profile, "prepare") && {
          prepare: prepareRefs(uniqueIds(profile.prepare, field + ".prepare"), field + ".prepare"),
        }),
        ...(Object.hasOwn(profile, "fail_fast") && { fail_fast: failFast(profile.fail_fast, field) }),
        ...(Object.hasOwn(profile, "timeout_ms") && {
          timeout_ms: positiveInteger("timeout_ms", 0, 2_147_483_647, profile, field),
        }),
        ...(Object.hasOwn(profile, "prepare_timeout_ms") && {
          prepare_timeout_ms: positiveInteger("prepare_timeout_ms", 0, 2_147_483_647, profile, field),
        }),
      };
    }
    return profiles;
  }
  const overridesByRepo: VerificationSettings["repos"] = Object.create(null);
  const originalKeys = new Map<string, string>();
  for (const [key, value] of Object.entries(
    record(v.repos === undefined ? {} : v.repos, verificationPath + ".repos"),
  )) {
    const path = verificationPath + ".repos." + key;
    const repo = canonicalRepoPath(root, str(key, path));
    if (!repos.includes(repo)) throw new Error(path + " does not match a registered repository");
    if (originalKeys.has(repo))
      throw new Error(
        path +
          " and " +
          verificationPath +
          ".repos." +
          originalKeys.get(repo) +
          " refer to the same repository " +
          repo,
      );
    originalKeys.set(repo, key);
    const settings = record(value, path);
    known(
      settings,
      [
        "prepare_timeout_ms",
        "timeout_ms",
        "max_parser_input_mb",
        "environment",
        "fail_fast",
        "prepare",
        "stages",
        "required_evidence",
        "non_advanceable_globs",
        "profiles",
        "required_profiles",
        "forbidden_paths",
      ],
      path,
    );
    if (!Object.keys(settings).length)
      throw new Error(
        path + " must configure environment, prepare, stages, required_evidence or prepare_timeout_ms",
      );
    overridesByRepo[repo] = {
      ...(Object.hasOwn(settings, "profiles") && {
        profiles: decodeProfiles(settings.profiles, path + ".profiles"),
      }),
      ...(Object.hasOwn(settings, "required_profiles") && {
        required_profiles: uniqueIds(settings.required_profiles, path + ".required_profiles"),
      }),
      ...(Object.hasOwn(settings, "forbidden_paths") && {
        forbidden_paths: nonAdvanceableGlobs(settings.forbidden_paths, path + ".forbidden_paths"),
      }),
      ...(Object.hasOwn(settings, "fail_fast") && { fail_fast: failFast(settings.fail_fast, path) }),
      ...(Object.hasOwn(settings, "max_parser_input_mb") && {
        max_parser_input_mb: parserInputMb(settings.max_parser_input_mb, path),
      }),
      ...(Object.hasOwn(settings, "prepare_timeout_ms") && {
        prepare_timeout_ms: positiveInteger("prepare_timeout_ms", 0, 2_147_483_647, settings, path),
      }),
      ...(Object.hasOwn(settings, "timeout_ms") && {
        timeout_ms: positiveInteger("timeout_ms", 0, 2_147_483_647, settings, path),
      }),
      ...(Object.hasOwn(settings, "environment") && {
        environment: verificationEnvironment(settings.environment, path + ".environment"),
      }),
      ...(Object.hasOwn(settings, "prepare") && {
        prepare: prepareRefs(settings.prepare, path + ".prepare"),
      }),
      ...(Object.hasOwn(settings, "stages") && {
        stages: stageRefs(strings(settings.stages, path + ".stages"), path + ".stages"),
      }),
      ...(Object.hasOwn(settings, "required_evidence") && {
        required_evidence: requiredEvidence(settings.required_evidence, path + ".required_evidence"),
      }),
      ...(Object.hasOwn(settings, "non_advanceable_globs") && {
        non_advanceable_globs: nonAdvanceableGlobs(
          settings.non_advanceable_globs,
          path + ".non_advanceable_globs",
        ),
      }),
    };
  }
  const timeout_ms = positiveInteger("timeout_ms", defaultVerificationTimeout, 2_147_483_647);
  const verification: Effective<VerificationSettings> = {
    kind: "verification",
    id: "default",
    source,
    value: {
      ...(Object.hasOwn(v, "profiles") && {
        profiles: decodeProfiles(v.profiles, verificationPath + ".profiles"),
      }),
      ...(Object.hasOwn(v, "required_profiles") && {
        required_profiles: uniqueIds(v.required_profiles, verificationPath + ".required_profiles"),
      }),
      ...(Object.hasOwn(v, "forbidden_paths") && {
        forbidden_paths: nonAdvanceableGlobs(v.forbidden_paths, verificationPath + ".forbidden_paths"),
      }),
      ...(v.max_concurrent !== undefined && {
        max_concurrent: positiveInteger("max_concurrent", 1, Number.MAX_SAFE_INTEGER),
      }),
      ...(Object.hasOwn(v, "max_parser_input_mb") && {
        max_parser_input_mb: parserInputMb(v.max_parser_input_mb, verificationPath),
      }),
      timeout_ms,
      fail_fast: Object.hasOwn(v, "fail_fast") ? failFast(v.fail_fast, verificationPath) : false,
      prepare_timeout_ms: positiveInteger("prepare_timeout_ms", Math.max(300_000, timeout_ms), 2_147_483_647),
      failure_log_retention_days: positiveInteger("failure_log_retention_days", 7, Number.MAX_SAFE_INTEGER),
      environment: verificationEnvironment(
        v.environment === undefined ? "worktree" : v.environment,
        verificationPath + ".environment",
      ),
      prepare: Object.hasOwn(v, "prepare") ? prepareRefs(v.prepare, verificationPath + ".prepare") : [],
      stages:
        v.stages === undefined || (Array.isArray(v.stages) && !v.stages.length)
          ? []
          : stageRefs(strings(v.stages, verificationPath + ".stages"), verificationPath + ".stages"),
      required_evidence:
        v.required_evidence === undefined
          ? []
          : requiredEvidence(v.required_evidence, verificationPath + ".required_evidence"),
      ...(Object.hasOwn(v, "non_advanceable_globs") && {
        non_advanceable_globs: nonAdvanceableGlobs(
          v.non_advanceable_globs,
          verificationPath + ".non_advanceable_globs",
        ),
      }),
      repos: overridesByRepo,
    },
  };
  for (const repo of repos) {
    const { profiles, required_profiles } = resolveVerificationForRepo({ verification }, repo);
    const path = Object.hasOwn(overridesByRepo[repo] ?? {}, "required_profiles")
      ? verificationPath + ".repos." + originalKeys.get(repo) + ".required_profiles"
      : verificationPath + ".required_profiles";
    for (const [index, name] of required_profiles.entries()) {
      if (!Object.hasOwn(profiles, name))
        throw new Error(
          `${path}[${index}] references unknown verification profile "${name}" for repository "${repo}"`,
        );
    }
  }
  return verification;
}
