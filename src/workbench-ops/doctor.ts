import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { loadApplyMap } from "../apply/cards";
import { compactBudgetWarning } from "../hooks/compact-rules";
import {
  findWorkbenchRoot,
  isProductionDb,
  loadDbEnvironments,
  loadModelsConfig,
  loadWorkbenchConfig,
  productionHosts,
  repoCardPath,
  reviewRoleModel,
  reviewRoles,
} from "../workbench/config";
import {
  localPath,
  readRequired,
  resolveInstanceSettings,
  isProjectVerification,
  missingVerificationStages,
  resolveVerificationForRepo,
} from "../workbench/instance";
import { runsWarning } from "../ledger/heavy-runs";
import { Ledger } from "../ledger/store";
import { hash, checkMigration, missingLockRecovery, type InstallLock } from "../assets/managed-assets";
import type { ExtensionKind } from "../workbench/instance-contracts";
import { runtimeWarnings } from "../workbench/runtime-config";
import { diagnoseInstanceActionPrograms } from "../workbench/instance-actions";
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
    missing("runs_cleanup", "workbench", "可配置 runs 清理与体积告警规则。");
  return hints;
}

export function doctorWorkbench(targetDir?: string): {
  ok: boolean;
  root: string;
  issues: DoctorIssue[];
  extension_hints: ExtensionHint[];
} {
  let root = resolve(targetDir ?? process.cwd());
  const issues: DoctorIssue[] = [];
  try {
    root = findWorkbenchRoot(targetDir, targetDir !== undefined);
    return inspectWorkbench(root, issues);
  } catch (e) {
    return {
      root,
      ok: false,
      extension_hints: [],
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
  // The release launcher remains usable even when an installed entry point has changed.
  let hints: ExtensionHint[] = [];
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

  let warnTotalMb: number;
  try {
    checkMigration(root);
    const effective = resolveInstanceSettings(root);
    warnTotalMb = effective.runsCleanup.value.warn_total_mb;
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
    return { ok: false, root, issues, extension_hints: hints };
  }
  // 2. Codex config / hooks / agents parse + models.toml consistency checks
  for (const tomlRel of [".codex/config.toml", ".workbench/models.toml"]) {
    const p = join(root, tomlRel);
    if (!existsSync(p)) {
      issues.push({ level: "error", check: "config", message: `Missing ${tomlRel}` });
      continue;
    }
    try {
      const config = Bun.TOML.parse(readFileSync(p, "utf8")) as {
        agents?: { max_threads?: unknown; max_depth?: unknown };
      };
      if (tomlRel === ".codex/config.toml") {
        for (const [key, expected] of [
          ["max_threads", 8],
          ["max_depth", 2],
        ] as const) {
          if (config.agents?.[key] !== expected)
            issues.push({
              level: "warn",
              check: "agents",
              message: `${tomlRel} [agents] ${key} must be ${expected}; run 'forge sync'`,
            });
        }
      }
    } catch (e) {
      issues.push({
        level: "error",
        check: "config",
        message: `Invalid TOML in ${tomlRel}: ${String(e)}`,
      });
    }
  }

  const hooksPath = join(root, ".codex", "hooks.json");
  if (!existsSync(hooksPath)) {
    issues.push({ level: "error", check: "hooks", message: "Missing .codex/hooks.json" });
  } else {
    try {
      const h = JSON.parse(readFileSync(hooksPath, "utf8")) as { hooks?: Record<string, unknown> };
      for (const reqEv of ["PreToolUse", "PostToolUse", "SessionStart", "PostCompact", "UserPromptSubmit"]) {
        if (!h.hooks?.[reqEv]) {
          issues.push({
            level: "warn",
            check: "hooks",
            message: `.codex/hooks.json missing ${reqEv} hook`,
          });
        }
      }
    } catch (e) {
      issues.push({
        level: "error",
        check: "hooks",
        message: `Invalid JSON in .codex/hooks.json: ${String(e)}`,
      });
    }
  }

  const compactWarning = compactBudgetWarning(root);
  if (compactWarning) issues.push({ level: "warn", check: "compact-budget", message: compactWarning });

  const models = loadModelsConfig(root);
  const expectedAgentModel: Record<string, { model: string; effort: string }> = {
    "implementer.toml": models.tiers.standard,
    "scanner.toml": models.tiers.mechanical,
    "executor.toml": models.tiers.mechanical,
    "analyst.toml": models.tiers.deep,
    "reviewer.toml": models.tiers.deep,
    "review-controller.toml": models.tiers.deep,
  };
  for (const role of reviewRoles) expectedAgentModel[`reviewer-${role}.toml`] = reviewRoleModel(models, role);
  const agentsDir = join(root, ".codex", "agents");
  const controllerFile = "review-controller.toml";
  if (!existsSync(join(agentsDir, controllerFile)))
    issues.push({
      level: "warn",
      check: "agents",
      message: `Missing .codex/agents/${controllerFile}; run 'forge sync'`,
    });
  if (existsSync(agentsDir)) {
    for (const f of readdirSync(agentsDir)) {
      if (!f.endsWith(".toml")) continue;
      try {
        const parsed = Bun.TOML.parse(readFileSync(join(agentsDir, f), "utf8")) as Record<string, unknown>;
        if (!parsed.name || !parsed.description || !parsed.developer_instructions) {
          issues.push({
            level: "error",
            check: "agents",
            message: `.codex/agents/${f} missing required fields (name/description/developer_instructions)`,
          });
        }
        if (
          f === controllerFile &&
          (parsed.name !== "review-controller" || parsed.sandbox_mode !== "read-only")
        )
          issues.push({
            level: "warn",
            check: "agents",
            message: `.codex/agents/${f} requires name review-controller and read-only sandbox; run 'forge sync'`,
          });
        const exp = expectedAgentModel[f];
        if (exp && (parsed.model !== exp.model || parsed.model_reasoning_effort !== exp.effort)) {
          issues.push({
            level: "warn",
            check: "models",
            message: `.codex/agents/${f} (${parsed.model}/${parsed.model_reasoning_effort}) out of sync with models.toml (${exp.model}/${exp.effort}); run 'forge sync'`,
          });
        }
      } catch (e) {
        issues.push({
          level: "error",
          check: "agents",
          message: `Invalid TOML in .codex/agents/${f}: ${String(e)}`,
        });
      }
    }
  }

  // 3. Skills & relative symlinks check
  const skillsDir = join(root, ".agents", "skills");
  if (existsSync(skillsDir)) {
    for (const entry of readdirSync(skillsDir)) {
      const full = join(skillsDir, entry);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(full);
        if (isAbsolute(linkTarget)) {
          issues.push({
            level: "error",
            check: "symlinks",
            message: `.agents/skills/${entry} uses non-portable absolute symlink: ${linkTarget}`,
          });
        }
        if (!existsSync(join(full, "SKILL.md"))) {
          issues.push({
            level: "error",
            check: "symlinks",
            message: `.agents/skills/${entry} is a broken symlink (missing SKILL.md)`,
          });
        }
      }
    }
  }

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

  return {
    extension_hints: hints,
    ok: !issues.some((i) => i.level === "error"),
    root,
    issues,
  };
}

function inspectSkillSources(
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

export function checkCodexHooksTrust(
  workbenchRoot: string,
  codexHome?: string,
): { checked: boolean; trustedCount: number; totalCount: number; hooksPath: string } {
  const hooksPath = join(workbenchRoot, ".codex", "hooks.json");
  const resolvedHooksPath = existsSync(hooksPath) ? realpathSync(hooksPath) : hooksPath;
  const homeDir = codexHome ?? process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const configPath = join(homeDir, "config.toml");

  if (!existsSync(resolvedHooksPath) || !existsSync(configPath)) {
    return { checked: false, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
  }

  try {
    const hooksJson = JSON.parse(readFileSync(resolvedHooksPath, "utf8")) as {
      hooks?: Record<string, Array<{ hooks?: unknown[] }>>;
    };
    let totalCount = 0;
    for (const groups of Object.values(hooksJson.hooks ?? {})) {
      if (!Array.isArray(groups)) continue;
      for (const g of groups) {
        if (Array.isArray(g?.hooks)) totalCount += g.hooks.length;
      }
    }
    if (totalCount === 0) {
      return { checked: true, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
    }

    const parsedConfig = Bun.TOML.parse(readFileSync(configPath, "utf8")) as {
      hooks?: {
        state?: Record<string, { enabled?: boolean; trusted_hash?: string }>;
      };
    };
    const stateMap = parsedConfig.hooks?.state ?? {};
    let trustedCount = 0;
    for (const [key, state] of Object.entries(stateMap)) {
      if (
        (key.startsWith(`${resolvedHooksPath}:`) ||
          key.startsWith(`file:${resolvedHooksPath}:`) ||
          key.startsWith(`${hooksPath}:`) ||
          key.startsWith(`file:${hooksPath}:`)) &&
        state?.enabled !== false &&
        typeof state?.trusted_hash === "string" &&
        state.trusted_hash.length > 0
      ) {
        trustedCount++;
      }
    }
    return { checked: true, trustedCount, totalCount, hooksPath: resolvedHooksPath };
  } catch {
    return { checked: false, trustedCount: 0, totalCount: 0, hooksPath: resolvedHooksPath };
  }
}
