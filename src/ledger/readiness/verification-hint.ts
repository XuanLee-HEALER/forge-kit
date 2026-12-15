import { basename } from "node:path";
import { isOid, offlineGitInvocation, runProcess } from "../../git/git";
import type { Context } from "./readiness-context";

const manifests = new Set([
  "package.json",
  "bun.lock",
  "bun.lockb",
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "go.mod",
  "go.sum",
  "pyproject.toml",
  "uv.lock",
  "poetry.lock",
  "Cargo.toml",
  "Cargo.lock",
  "Makefile",
]);

/** Match project-relative build signals at the root or inside a nested package. */
function buildInput(path: string) {
  const name = basename(path);
  return (
    manifests.has(name) ||
    name.startsWith("Dockerfile") ||
    (name.startsWith("requirements") && name.endsWith(".txt")) ||
    /(?:^|\/)scripts\/build[^/]*$/.test(path)
  );
}

/** Preserve both sides of renames. A missing or unreadable comparison is distinct from an empty diff. */
function touchedInputs(dir: string, base: string | null, head: string) {
  if (!base || !isOid(base) || !isOid(head)) return;
  try {
    const { argv, env } = offlineGitInvocation(dir, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      "--no-relative",
      "--ignore-submodules=none",
      base + ".." + head,
      "--",
    ]);
    const result = runProcess(argv, { env, maxBuffer: 32 * 1024 * 1024 });
    if (result.code || (result.stdout && !result.stdout.endsWith("\0"))) return;
    return result.stdout.split("\0").filter(buildInput).sort();
  } catch {
    // Advisory Git reads cannot create a readiness gap.
    return;
  }
}

/** Advise Root only for a candidate lacking a matching full pass. An empty isolated setup always merits a check. */
export function verificationHint(
  repo: string,
  { environment, prepare }: NonNullable<Context["verification"]>,
  dir: string,
  base: string | null,
  head: string,
) {
  const paths = touchedInputs(dir, base, head);
  const configured = prepare.length > 0;
  let recommendation: "use_configured" | "prefer_isolated" | "configure_prepare_or_confirm_worktree" =
    "use_configured";
  let reason: string;
  if (environment === "isolated") {
    if (configured) reason = "Isolated verification already includes preparation.";
    else {
      recommendation = "configure_prepare_or_confirm_worktree";
      reason =
        "No isolated preparation is configured. Check for missing steps or proceed if none are needed.";
    }
  } else if (paths?.length) {
    recommendation = configured ? "prefer_isolated" : "configure_prepare_or_confirm_worktree";
    reason = configured
      ? "Dependency or build files changed. Use the configured preparation in an isolated checkout."
      : "Dependency or build files changed. Configure preparation or confirm local dependencies.";
  } else reason = paths ? "No dependency or build files changed." : "";
  if (!paths) reason = ("Diff unavailable. Check dependency and build changes manually. " + reason).trimEnd();
  return {
    repo,
    configured_environment: environment,
    prepare_configured: configured,
    prepare_actions: prepare,
    touched_dependency_or_build_files: paths ?? [],
    recommendation,
    reason,
  };
}
