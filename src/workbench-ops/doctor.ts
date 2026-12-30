import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { rexStatus } from "../rex/status";
import { loadApplyMap } from "../apply/cards";
import {
  findWorkbenchRoot,
  isProductionDb,
  loadDbEnvironments,
  loadWorkbenchConfig,
  productionHosts,
  repoCardPath,
} from "../workbench/config";
import {
  localPath,
  readRequired,
  resolveInstanceSettings,
  isProjectVerification,
  missingVerificationStages,
  resolveVerificationForRepo,
} from "../workbench/instance";
import { runsWarning } from "../ledger/maintenance/heavy-runs";
import { Ledger } from "../ledger/store";
import { hash, checkMigration, missingLockRecovery, type InstallLock } from "../assets/managed-assets";
import type { ExtensionKind } from "../workbench/instance-contracts";
import { runtimeWarnings } from "../workbench/runtime-config";
import { diagnoseInstanceActionPrograms } from "../workbench/instance-actions";

import { inspectCodexConfiguration } from "./doctor-codex";
import { configurationHygiene, recentVerificationHygiene, type VerificationHygiene } from "./doctor-hygiene";
import { inspectVerificationInputs } from "./doctor-verification";
import { type DoctorIssue, inspectSkillSources } from "./doctor-skills";
export type { DoctorIssue } from "./doctor-skills";
export { checkCodexHooksTrust } from "./doctor-hooks-trust";
interface ExtensionHint {
  extension: ExtensionKind;
  scope: string;
  why: string;
  contract_cmd: string;
}

function extensionHints(config: ReturnType<typeof resolveInstanceSettings>): ExtensionHint[] {
  const hints: ExtensionHint[] = [];
  function missing(extension: ExtensionKind, scope: string, why: string) {
    if (config.optionalSkips.has(extension)) return;
    hints.push({ extension, scope, why, contract_cmd: "forge instance contract " + extension });
  }
  for (const repo of config.repos) {
    const { stages } = resolveVerificationForRepo(config, repo);
    if (!stages.length) missing("verification", repo, "该仓尚未配置验证阶段。");
    for (const id of stages) {
      if (!config.stages.get(id)?.value.failure_parser)
        missing(
          "failure_parser",
          repo + ":" + id,
          "主干绿灯可跳过。存在存量失败且需要 bw- 精准匹配时，请让阶段直接输出 forge.failures.v1 或绑定 failure_parser。",
        );
    }
    if (!config.review) missing("review", repo, "可按验证深度或改动路径指定必需评审角色。");
    const absent = (["status", "logs", "metrics", "query"] as const).filter(
      (key) => !config.runtime.has(key),
    );
    if (absent.length) missing("runtime", repo, "尚未接入的只读查询：" + absent.join(", ") + "。");
    if (!["ship", "review", "triage", "bugfix"].some((id) => config.skillSources.has(id)))
      missing("skill_addenda", repo, "交付、评审与排障技能均未配置项目补充说明。");
    if (!config.techStack.has(repo)) missing("tech_stack", repo, "可为该仓配置技术栈选型规则。");
  }
  if (config.runsCleanup.source === "core")
    missing(
      "runs_cleanup",
      "workbench",
      "可配置 runs 清理与体积告警规则，包括可回收路径、活跃任务缓存与清理触发时机。",
    );
  return hints;
}

export function doctorWorkbench(targetDir?: string): {
  ok: boolean;
  root: string;
  issues: DoctorIssue[];
  extension_hints: ExtensionHint[];
  verification_hygiene: VerificationHygiene[];
  rex: ReturnType<typeof rexStatus>;
} {
  const rex = rexStatus();
  let root = resolve(targetDir ?? process.cwd());
  const issues: DoctorIssue[] = [];
  try {
    root = findWorkbenchRoot(targetDir, targetDir !== undefined);
    return { ...inspectWorkbench(root, issues), rex };
  } catch (e) {
    return {
      root,
      rex,
      ok: false,
      extension_hints: [],
      verification_hygiene: [],
      issues: [
        ...issues,
        {
          level: "error",
          check: "configuration",
          message: String(e) + "; repair the indicated path and retry",
        },
      ],
    };
  }
}

function inspectWorkbench(root: string, issues: DoctorIssue[]) {
  const lock = inspectInstalledAssets(root, issues);
  const instance = inspectInstanceConfiguration(root, lock, issues);
  if (!instance.ok)
    return { ok: false, root, issues, extension_hints: instance.hints, verification_hygiene: [] };
  inspectCodexConfiguration(root, issues);
  const cfg = inspectCredentials(root, issues);
  inspectReposAndLedger(root, cfg, instance.warnTotalMb, issues, instance.hygiene);
  return {
    extension_hints: instance.hints,
    verification_hygiene: instance.hygiene,
    ok: !issues.some((i) => i.level === "error"),
    root,
    issues,
  };
}

/** Diagnose installed assets and return the manifest for subsequent skill checks. */
function inspectInstalledAssets(root: string, issues: DoctorIssue[]) {
  // The release launcher remains usable even when an installed entry point has changed.
  const releaseRepair = "From the forge-kit release directory, run ./bin/forge sync " + Bun.$.escape(root);
  for (const name of ["forge", "cli.js"]) {
    const path = localPath(root, ".workbench/bin/" + name);
    try {
      const st = statSync(path);
      const executable = name === "forge";
      if (!st.isFile() || !(st.mode & 0o444) || (executable && !(st.mode & 0o111)))
        throw new Error("permissions");
      accessSync(path, constants.R_OK | (executable ? constants.X_OK : 0));
    } catch {
      issues.push({
        level: "error",
        check: "bins",
        message:
          "Missing or inaccessible " +
          path +
          ". If the file exists but cannot be read, restore read permission or move it aside. " +
          releaseRepair,
      });
    }
  }
  const agentsPath = localPath(root, "AGENTS.md");
  const agentsMissing = !existsSync(agentsPath);
  if (agentsMissing || readRequired(agentsPath).length >= 8000)
    issues.push({
      level: "error",
      check: "agents-md",
      message: agentsMissing
        ? "Missing " + agentsPath + ". " + releaseRepair
        : agentsPath + " must be under 8000 bytes; move the edited file aside. " + releaseRepair,
    });

  const lockPath = localPath(root, ".workbench/kit-lock.json");
  if (!existsSync(lockPath))
    issues.push({
      level: "error",
      check: "lock",
      message: missingLockRecovery(root, lockPath),
    });
  const lock = existsSync(lockPath)
    ? (JSON.parse(readRequired(lockPath).toString()) as InstallLock)
    : undefined;
  if (lock) {
    for (const [path, expected] of Object.entries(lock.managed_files ?? {})) {
      try {
        const dest = localPath(root, path);
        if (!existsSync(dest))
          issues.push({
            level: "error",
            check: "projection",
            message: "Missing " + dest + ". " + releaseRepair,
          });
        else if (hash(readRequired(dest)) !== expected)
          issues.push({
            level: "error",
            check: "projection",
            message:
              dest + " differs from the installed manifest; move the edited file aside. " + releaseRepair,
          });
      } catch (error) {
        issues.push({
          level: "error",
          check: "projection",
          message: String(error) + "; restore read permission or move the file aside. " + releaseRepair,
        });
      }
    }
  }

  return lock;
}

/** Keep configuration failures local so earlier diagnostics and extension hints survive. */
function inspectInstanceConfiguration(root: string, lock: InstallLock | undefined, issues: DoctorIssue[]) {
  let hints: ExtensionHint[] = [];
  let warnTotalMb: number;
  let hygiene: VerificationHygiene[];
  try {
    checkMigration(root);
    const effective = resolveInstanceSettings(root);
    warnTotalMb = effective.runsCleanup.value.warn_total_mb;
    hygiene = configurationHygiene(effective);
    inspectVerificationInputs(root, effective, issues);
    diagnoseInstanceActionPrograms(root, effective);
    hints = extensionHints(effective);
    const candidateActions = new Set<string>();
    for (const repo of effective.repos) {
      const { environment, prepare, stages } = resolveVerificationForRepo(effective, repo);
      if (!stages.length)
        issues.push({ level: "warn", check: "verification", message: missingVerificationStages(repo) });
      if (environment === "isolated") {
        for (const id of stages) candidateActions.add(effective.stages.get(id)!.value.action);
      }
      for (const id of prepare) candidateActions.add(id);
    }
    for (const message of runtimeWarnings(effective.runtime))
      issues.push({ level: "warn", check: "runtime", message });
    const projectChecks = [...candidateActions]
      .map((id) => effective.actions.get(id)!)
      .filter(
        ({ value }) =>
          isProjectVerification(value, effective.repos) &&
          (value.inputs?.length || (value.argv[0].includes("/") && !isAbsolute(value.argv[0]))),
      );
    if (projectChecks.length)
      issues.push({
        level: "warn",
        check: "verification",
        message:
          "forge verify checks repository-relative files at the selected commit for actions: " +
          projectChecks.map((action) => action.id).join(", "),
      });
    for (const id of effective.delivery.value.stages) {
      const stage = effective.stages.get(id)!;
      if (stage.source === "core") continue;
      const missing: string[] = [];
      const action = effective.actions.get(stage.value.action)!;
      if (!action.value.inputs) missing.push("extensions.actions." + action.id + ".inputs");
      const observe = stage.value.observe;
      if (!observe) missing.push("extensions.stages." + id + ".observe");
      else if (!effective.actions.get(observe)!.value.inputs)
        missing.push("extensions.actions." + observe + ".inputs");
      if (missing.length)
        issues.push({
          level: "warn",
          check: "delivery",
          message:
            stage.source +
            " stage " +
            id +
            " requires " +
            missing.join(", ") +
            " before a protected run can be registered",
        });
    }
    if (lock) inspectSkillSources(root, lock, effective, issues);
  } catch (err) {
    issues.push({
      level: "error",
      check: String(err).includes("ship-policy") ? "ship-policy" : "configuration",
      message: String(err),
    });
    return { ok: false as const, hints };
  }
  return { ok: true as const, hints, warnTotalMb, hygiene };
}

/** Check credential configuration and return the loaded workbench config for repo checks. */
function inspectCredentials(root: string, issues: DoctorIssue[]) {
  // 4. Plaintext secret scan + private .gitignore protection
  const secretChecks = [
    "AGENTS.md",
    "AGENTS.local.md",
    ".codex/config.toml",
    ".codex/hooks.json",
    ".workbench/workbench.yaml",
    ".workbench/models.toml",
  ];
  const secretRe =
    /(sk-[A-Za-z0-9_-]{20,}|ANTHROPIC_AUTH_TOKEN\s*[:=]\s*["']?sk-|OPENAI_API_KEY\s*[:=]\s*["']?sk-)/;
  for (const rel of secretChecks) {
    const p = join(root, rel);
    if (!existsSync(p)) continue;
    if (secretRe.test(readFileSync(p, "utf8"))) {
      issues.push({
        level: "error",
        check: "secrets",
        message: `Potential plaintext API key detected in ${rel}`,
      });
    }
  }
  if (!existsSync(join(root, ".workbench", "env", ".gitignore"))) {
    issues.push({
      level: "warn",
      check: "secrets",
      message: "Missing .workbench/env/.gitignore to guard local credentials",
    });
  }

  const dbEnvironments = loadDbEnvironments(root, { strict: true, validateShadowed: true });
  const cfg = loadWorkbenchConfig(root);
  const hosts = productionHosts(cfg, dbEnvironments);
  for (const [name, entry] of Object.entries(dbEnvironments)) {
    if (isProductionDb(name, entry, hosts) && (!entry.ro?.user || !entry.rw?.user))
      issues.push({
        level: "warn",
        check: "db-credentials",
        message: "Migrate production credentials to split ro/rw accounts.",
      });
  }

  if (cfg.guard.require_prod_db_hosts && hosts.length === 0) {
    issues.push({
      level: "error",
      check: "prod-guard",
      message:
        "guard.require_prod_db_hosts is true but no prod_db_hosts configured in workbench.yaml or environments.json",
    });
  }

  return cfg;
}

/** Check registered repo cards and verify the ledger, preserving local ledger errors. */
function inspectReposAndLedger(
  root: string,
  cfg: ReturnType<typeof loadWorkbenchConfig>,
  warnTotalMb: number,
  issues: DoctorIssue[],
  hygiene: VerificationHygiene[],
) {
  // 6. Registered repos have cards & exist on disk
  for (const repo of cfg.repos) {
    const card = repoCardPath(root, repo);
    if (!existsSync(card)) {
      issues.push({
        level: "warn",
        check: "repos",
        message: `Registered repo "${repo}" has no repo card at ${relative(root, card)}`,
      });
    }
  }
  issues.push(...loadApplyMap(root).issues);

  // 7. Ledger hash-chain integrity
  try {
    const ledger = new Ledger(root, { readonly: true });
    try {
      const warning = runsWarning(ledger, warnTotalMb);
      if (warning) issues.push({ level: "warn", check: "runs", message: warning });
      hygiene.push(...recentVerificationHygiene(ledger));
      const v = ledger.verify();
      for (const message of v.errors) issues.push({ level: "error", check: "ledger", message });
    } finally {
      ledger.closeDb();
    }
  } catch (e) {
    issues.push({
      level: "error",
      check: "ledger",
      message: `Ledger check failed: ${String(e)}`,
    });
  }
}
