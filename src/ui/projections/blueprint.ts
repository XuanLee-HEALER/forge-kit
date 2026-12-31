import { inspectWorkbenchConfiguration, inspectReadableConfiguration } from "../../workbench/doctor";
import type { DoctorIssue } from "../../workbench/doctor-skills";
import type { VerificationHygiene } from "../../workbench/doctor-hygiene";
import { checkCodexHooksTrust } from "../../workbench/doctor-hooks-trust";
import { inspectLedger, unknownRuns } from "../../ledger/maintenance/doctor";
import type { ReadLedger } from "./ledger-reader";
import type { InstanceSummary } from "../instances";
import { blueprintExtensions, blueprintRepos } from "./blueprint-settings";

export type Blueprint = {
  repositories: ReturnType<typeof blueprintRepos> | null;
  extensions: ReturnType<typeof blueprintExtensions> | null;
  hooks_trust: Pick<ReturnType<typeof checkCodexHooksTrust>, "checked" | "trustedCount" | "totalCount">;
  issues: DoctorIssue[];
  verification_hygiene: VerificationHygiene[] | null;
  runs: ReturnType<typeof unknownRuns>;
};

/** Materialize the shared static and ledger diagnostics outside any encompassing transaction. */
export function blueprint(ledger: ReadLedger, _instance: InstanceSummary): Blueprint {
  const root = ledger.workbenchRoot;
  const issues: DoctorIssue[] = [];
  const { checked, trustedCount, totalCount } = checkCodexHooksTrust(root);
  const value: Blueprint = {
    repositories: null,
    extensions: null,
    hooks_trust: { checked, trustedCount, totalCount },
    issues,
    verification_hygiene: null,
    runs: unknownRuns(),
  };
  try {
    const result = inspectWorkbenchConfiguration(root, issues);
    if (result.ok) {
      value.repositories = blueprintRepos(result.settings);
      value.extensions = blueprintExtensions(root, result.settings);
      value.verification_hygiene = result.hygiene;
      value.runs = inspectLedger(ledger, result.warnTotalMb, issues, result.hygiene);
    }
  } catch (error) {
    issues.push({
      level: "error",
      check: "configuration",
      message: String(error) + "; repair the indicated path and retry",
    });
  }
  return value;
}

type Health = {
  status: "healthy" | "warning" | "error";
  issue_count: number | null;
  hygiene_count: number | null;
  hooks_trusted: number | null;
  hooks_total: number | null;
  top_issue: DoctorIssue | null;
  runs_bytes: number | null;
};

export function unknownHealth(instance: InstanceSummary): Health {
  return {
    status: instance.unavailable_reason ? "error" : "warning",
    issue_count: null,
    hygiene_count: null,
    hooks_trusted: null,
    hooks_total: null,
    top_issue: {
      level: instance.unavailable_reason ? "error" : "warn",
      check: "diagnostics",
      message: instance.unavailable_reason ?? "Workbench diagnostics have not completed.",
    },
    runs_bytes: null,
  };
}

export function blueprintHealth(value: Blueprint): Health {
  const { hooks_trust: hooks, issues, runs, verification_hygiene: hygiene } = value;
  const error = issues.find((issue) => issue.level === "error");
  const incomplete =
    !hooks.checked || runs.incomplete || !hygiene || !value.repositories || !value.extensions;
  const untrusted = hooks.checked && hooks.trustedCount < hooks.totalCount;
  return {
    status: error
      ? "error"
      : issues.length || hygiene?.length || incomplete || untrusted
        ? "warning"
        : "healthy",
    issue_count: issues.length,
    hygiene_count: hygiene?.length ?? null,
    hooks_trusted: hooks.checked ? hooks.trustedCount : null,
    hooks_total: hooks.checked ? hooks.totalCount : null,
    top_issue:
      error ??
      issues[0] ??
      (untrusted
        ? { level: "warn", check: "hooks_trust", message: "Some Codex hooks are untrusted." }
        : incomplete
          ? { level: "warn", check: "diagnostics", message: "Workbench diagnostics are incomplete." }
          : null),
    runs_bytes: runs.total_bytes,
  };
}

export function lightBlueprint(value: Blueprint) {
  return {
    repositories:
      value.repositories?.map(({ repo, verification }) => ({
        repo,
        verification_stage_count: verification.stages.length,
      })) ?? null,
    extensions: value.extensions
      ? Object.fromEntries(Object.entries(value.extensions).map(([name, { status }]) => [name, { status }]))
      : null,
  };
}

/** Preserve the old overview's narrow scope, status and diagnostic phrases. */
export function legacyDoctor(ledger: ReadLedger, instance: InstanceSummary) {
  const issues: DoctorIssue[] = [];
  if (!instance.kit_version)
    issues.push({ level: "warn", check: "kit_lock", message: "Kit version could not be verified." });
  try {
    inspectReadableConfiguration(ledger.workbenchRoot);
  } catch {
    issues.push({
      level: "error",
      check: "configuration",
      message: "Workbench configuration could not be verified. Check it locally and retry.",
    });
  }
  return {
    status: issues.some((issue) => issue.level === "error")
      ? "unavailable"
      : issues.length
        ? "warning"
        : "healthy",
    scope: "Workbench configuration and ledger readability",
    checked_at: new Date().toISOString(),
    issues,
  };
}
