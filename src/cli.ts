import { parseArgs } from "node:util";
import { printInstanceContracts } from "./instance-contracts";
import { findWorkbenchRoot } from "./config";
import { resolveInstance, runInstanceStage } from "./instance";
import { checkMigration } from "./managed-assets";
import { instanceInstalledSkill, listInstanceInstalledSkills } from "./skills";
import { checkCodexHooksTrust, doctorWorkbench } from "./workbench/doctor";
import { initWorkbench, syncWorkbench } from "./workbench/install";
import { addRepo } from "./workbench/repos";

export { findKitRoot } from "./kit-root";
export type { DoctorIssue } from "./workbench/doctor";
export { addRepo, checkCodexHooksTrust, doctorWorkbench, initWorkbench, syncWorkbench };

export async function runForgeCli(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(`forge-kit CLI

Usage:
  forge init <dir> [--name <name>] [--git-org <org>] [--force]
  forge add-repo <repo-path> [--workbench <dir>] [--force]
  forge sync [<dir>]
  forge doctor [<dir>] [--json]
  forge apply [<dir>] [--repo <path>...] [--focus <rel-path>...] [--days N] [--json]
  forge apply check [--repo <r>] [--domain <d> | --path <rel-path>...] [--json]
  forge apply status [--repo <r>] [--json]
  forge instance list [--json]
  forge instance contract [kind] [--json]
  forge instance show <kind> <id> [--json]
  forge instance show review default --json
    Shows the configured review policy in value, with source pointing to workbench.yaml.
    List omits the review item when extensions.review is absent.
  forge instance run <stage-id>
  forge rt <list|status|changes|logs|query|metrics> [--json]
  forge verify --task <task-id> [--repo <repo>] [--cwd <checkout>] [--mode all] [--isolated]
  forge verify --task <task-id> [--repo <repo>] --kind lint|test|build|hurl -- <command> [args...]
    A run with zero tests can pass when the command exits 0 and verification checks succeed.
  forge ledger waiver <create|list|revoke> [--help]
  forge ledger readiness <task-id> [--repo <repo>] [--json]
  forge ship | ledger | git | guard | ledger-hook | dbcred | cmdfmt`);
    return;
  }

  if (cmd === "apply") {
    return (await import("./apply/cli")).runApplyCli(rest);
  }
  if (cmd === "rt") {
    return (await import("./rt/cli")).runRuntimeCli(rest);
  }

  if (cmd === "instance") {
    const [verb, ...args] = rest.filter((a) => a !== "--json");
    if (verb === "contract") {
      if (args.length > 1) throw Error("Usage: forge instance contract [kind] [--json]");
      return printInstanceContracts(args[0], rest.includes("--json"));
    }
    const root = findWorkbenchRoot();
    checkMigration(root);
    if (verb === "run" && args.length === 1) {
      process.exitCode = runInstanceStage(root, args[0]);
      return;
    }
    const c = resolveInstance(root);
    const items = [
      c.verification,
      c.delivery,
      ...(c.review ? [c.review] : []),
      ...c.actions.values(),
      ...c.stages.values(),
      ...c.skills.values(),
    ];
    if (verb === "list" && !args.length) {
      console.log(JSON.stringify([...items, ...listInstanceInstalledSkills(root)], null, 2));
      return;
    }
    if (verb === "show" && args.length === 2) {
      const found = items.find((i) => i.kind === args[0] && i.id === args[1]) ??
        (args[0] === "skill" ? instanceInstalledSkill(root, args[1]) : undefined);
      if (found) {
        console.log(JSON.stringify(found, null, 2));
        return;
      }
    }
    throw Error(
      "Expected forge instance list, contract [kind], show <kind> <id>, or run <stage-id>; check IDs with forge instance list and extension contracts with forge instance contract",
    );
  }
  if (cmd === "init") {
    const targetDir = rest[0];
    if (!targetDir) throw new Error("Usage: forge init <dir>");
    const { values } = parseArgs({
      args: rest.slice(1),
      options: {
        name: { type: "string" },
        "git-org": { type: "string" },
        force: { type: "boolean", default: false },
      },
    });
    const res = initWorkbench({
      targetDir,
      name: values.name,
      gitOrg: values["git-org"],
      force: Boolean(values.force),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "add-repo") {
    const repoPath = rest[0];
    if (!repoPath) throw new Error("Usage: forge add-repo <repo-path>");
    const { values } = parseArgs({
      args: rest.slice(1),
      options: {
        workbench: { type: "string" },
        force: { type: "boolean", default: false },
      },
    });
    const res = addRepo({
      repoPath,
      workbenchDir: values.workbench,
      force: Boolean(values.force),
    });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "sync") {
    const targetDir = rest[0];
    const res = syncWorkbench({ targetDir });
    console.log(JSON.stringify(res, null, 2));
  } else if (cmd === "doctor") {
    const targetDir = rest[0] && !rest[0].startsWith("-") ? rest[0] : undefined;
    const jsonMode = rest.includes("--json");
    const res = doctorWorkbench(targetDir);
    if (jsonMode) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`forge doctor (${res.root}): ${res.ok ? "OK" : "FAILED"}`);
      for (const issue of res.issues) {
        console.log(`  [${issue.level.toUpperCase()}] (${issue.check}) ${issue.message}`);
      }
      if (res.issues.length === 0) console.log("  All checks passed.");
      for (const hint of res.extension_hints)
        console.log(`  [HINT] (${hint.extension}, ${hint.scope}) ${hint.why} · ${hint.contract_cmd}`);
      const trust = checkCodexHooksTrust(res.root);
      if (trust.checked && trust.totalCount > 0 && trust.trustedCount < trust.totalCount) {
        console.log(
          `  [HINT] (hooks-trust) Codex hooks in ${trust.hooksPath} have ${trust.trustedCount}/${trust.totalCount} trusted handler(s) in ~/.codex/config.toml. Open Codex in this workbench and approve via /hooks (or Codex Desktop Settings -> Hooks) to activate guard & ledger hooks.`,
        );
      }
    }
    if (!res.ok) process.exitCode = 1;
  } else {
    throw new Error(`Unknown command: ${cmd}`);
  }
}
