import { readlinkSync } from "node:fs";
import { existsSync, lstatSync, readdirSync, readFileSync } from "../shared/read-observer";
import { isAbsolute, join } from "node:path";
import { compactBudgetWarning } from "./compact-rules";
import { loadModelsConfig, reviewRoleModel, reviewModelRoles } from "./config";
import type { DoctorIssue } from "./doctor-skills";

/** Check Codex TOML, hooks, agent models and installed skill links in order. */
export function inspectCodexConfiguration(root: string, issues: DoctorIssue[]) {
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
  for (const role of reviewModelRoles)
    expectedAgentModel[`reviewer-${role}.toml`] = reviewRoleModel(models, role);
  const agentsDir = join(root, ".codex", "agents");
  const readOnlyReviewAgents = ["review-controller.toml", "reviewer-security.toml"];
  for (const file of readOnlyReviewAgents)
    if (!existsSync(join(agentsDir, file)))
      issues.push({
        level: "warn",
        check: "agents",
        message: `Missing .codex/agents/${file}; run 'forge sync'`,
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
        const agentName = f.slice(0, -".toml".length);
        if (
          readOnlyReviewAgents.includes(f) &&
          (parsed.name !== agentName || parsed.sandbox_mode !== "read-only")
        )
          issues.push({
            level: "warn",
            check: "agents",
            message: `.codex/agents/${f} requires name ${agentName} and read-only sandbox; run 'forge sync'`,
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
}
