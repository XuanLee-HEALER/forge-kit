import { hasActiveChildTasks } from "../ledger/domain-queries/hook-tasks";
import { readLedgerSchemaVersion } from "../ledger/base/schema-version";
import { existsSync } from "node:fs";
import { basename } from "node:path";
import { proveCheckoutDefaultBranch } from "../git/default-branch";
import { locateRepo } from "../workbench/locate-repo";
import { runGit } from "../git/git";
import {
  checkoutChildTask,
  childProtectedBranch,
  requireChildDelivery,
  sessionChildTask,
} from "../ledger/child-policy/child-delivery";
import { envelope, requireChildEnvelope } from "../ledger/delivery/fast-track";
import { Ledger } from "../ledger/store";
import { ledgerDbPath } from "../ledger/base/types";
import { extractGitSubcommand, resolveGitDirFlags } from "../git/git-cmd";
import type { ShellInvocation } from "../command-analysis/shell-ast";
import { canonicalRepoPath, type WorkbenchConfig } from "../workbench/config";
import { readInstanceConfig } from "../workbench/instance-config";
import { deliveryPurposes } from "../workbench/instance-actions";
import { childPrDenial } from "./child-gh";
import { defaultBranchDenial, displayBranch } from "./default-branch";

function gitCall(call: ShellInvocation) {
  return call.prefix.bin === "git" ? extractGitSubcommand(["git", ...call.prefix.args]) : null;
}

function childCwd(call: ShellInvocation, git = gitCall(call)) {
  return resolveGitDirFlags(
    call.cwds.length === 1 ? call.cwds[0] : null,
    [...call.prefix.dirs, ...(git?.gitDirFlags ?? [])],
    true,
  );
}

/** Read the identity from ledger and checkout facts; explicit session ownership follows every invocation. */
export function childTaskCalls(
  root: string,
  cfg: WorkbenchConfig,
  commands: ShellInvocation[],
  cwd: string,
  session: string | undefined,
  deadline: number,
) {
  const calls = new Set<ShellInvocation>();
  if (!commands.length || !existsSync(ledgerDbPath(root))) return calls;
  const ledger = new Ledger(root, {
    readonly: true,
    busyTimeoutMs: Math.max(1, Math.min(500, deadline - Date.now())),
  });
  try {
    const version = readLedgerSchemaVersion(ledger.db);
    if (version === undefined || version < 7) return calls;
    if (sessionChildTask(ledger.db, session)) return new Set(commands);
    if (!hasActiveChildTasks(ledger.db)) return calls;
    const registered = new Set(cfg.repos.map((repo) => canonicalRepoPath(root, repo)));
    const locations = new Map<string, boolean>();
    const isChild = (dir: string | null) => {
      if (!dir) return false;
      if (!locations.has(dir)) {
        const location = locateRepo(root, dir, registered);
        locations.set(
          dir,
          !!location &&
            !location.isDetached &&
            !!checkoutChildTask(ledger, location.checkoutDir, location.branch),
        );
      }
      return locations.get(dir);
    };
    if (isChild(cwd)) return new Set(commands);
    for (const call of commands) if (isChild(childCwd(call))) calls.add(call);
    return calls;
  } finally {
    ledger.closeDb();
  }
}

function configuredDeliveryCommands(root: string) {
  const { ext } = readInstanceConfig(root);
  if (!ext.actions || typeof ext.actions !== "object") return [];
  const actions = Object.values(ext.actions) as { argv?: unknown; purpose?: string }[];
  const delivery = ext.delivery as { endpoint?: string } | undefined;
  return actions.flatMap((action) => {
    const { argv, purpose } = action ?? {};
    if (
      !purpose ||
      !deliveryPurposes.has(purpose) ||
      !Array.isArray(argv) ||
      !argv.length ||
      !argv.every((arg) => typeof arg === "string")
    )
      return [];
    return [
      {
        argv: [basename(argv[0]), ...argv.slice(1)],
        fat: purpose !== "prod-write" && delivery?.endpoint === "fat",
      },
    ];
  });
}

const readKube = new Set([
  "get",
  "describe",
  "logs",
  "top",
  "diff",
  "explain",
  "version",
  "api-resources",
  "api-versions",
]);

function kubeOperation(args: string[]) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) return arg;
    if (
      /^(?:-n|--(?:as|as-group|as-uid|cache-dir|certificate-authority|client-certificate|client-key|cluster|context|kubeconfig|namespace|password|profile|profile-output|request-timeout|server|tls-server-name|token|user|username))$/.test(
        arg,
      )
    )
      i++;
  }
  return "";
}

function childForgeDenial(
  root: string,
  call: ShellInvocation,
  workdirs: string[],
  session: string | undefined,
  deadline: number,
) {
  const [area, operation, ...args] = call.prefix.args;
  const ship = area === "ship" && operation === "run";
  const handoff = area === "ledger" && operation === "handoff";
  if (!ship && !handoff) return null;
  if (args.some((arg) => arg === "--help" || arg === "-h") || (ship && args.includes("--dry-run")))
    return null;
  const unknown = "子任务无法确定 Forge 交付目标。";
  if (call.words.some((word) => word.hasExpansion && !word.staticHomePath)) return unknown;
  const ledger = new Ledger(root, {
    readonly: true,
    busyTimeoutMs: Math.max(1, Math.min(500, deadline - Date.now())),
  });
  try {
    if (ship) {
      const option = args.findLastIndex((arg) => arg === "--envelope" || arg.startsWith("--envelope="));
      const id = args[option]?.split("=")[1] ?? args[option + 1];
      if (option < 0 || !id) return unknown;
      requireChildEnvelope(ledger, envelope(ledger, id), { session, workdirs });
    } else {
      // Handoff's first operand is the source task. Options may follow it.
      const task = args[0] && !args[0].startsWith("-") ? ledger.getTask(args[0]) : null;
      if (!task) return unknown;
      requireChildDelivery(ledger, [task.task_id], {
        endpoint: task.endpoint,
        production: args.some((arg) => /^(?:--sql)(?:=|$)/.test(arg)),
        session,
        workdirs,
      });
    }
  } catch (error) {
    return error instanceof Error ? error.message : unknown;
  } finally {
    ledger.closeDb();
  }
  return null;
}

/** Deny protected local merges, PR writes and identifiable production actions before baseline authorization. */
export function childTaskDenial(
  root: string,
  cfg: WorkbenchConfig,
  commands: ShellInvocation[],
  children: ReadonlySet<ShellInvocation>,
  toolWorkdir: string,
  session: string | undefined,
  deadline: number,
) {
  if (!children.size) return null;
  const { protected_branches, prod_tag_patterns } = cfg.guard;
  const productionTag = (tag: string) =>
    prod_tag_patterns.some((pattern) => new RegExp(pattern).test(tag.replace(/^refs\/tags\//, "")));
  const production = "子任务不能执行生产发布动作。";
  const configured = configuredDeliveryCommands(root);
  let changedTarget = false;
  for (const call of commands) {
    const { prefix, words } = call;
    const git = gitCall(call);
    if (children.has(call)) {
      const cwd = childCwd(call, git);
      if (prefix.bin === "forge") {
        const denied = childForgeDenial(
          root,
          call,
          cwd ? [toolWorkdir, cwd] : [toolWorkdir],
          session,
          deadline,
        );
        if (denied) return denied;
      }
      if (prefix.bin === "gh") {
        const denied = childPrDenial(call, changedTarget ? null : cwd, protected_branches);
        if (denied) return denied;
        const [domain, action, ...args] = prefix.args;
        if (
          domain === "release" &&
          ["create", "edit", "upload", "delete", "delete-asset"].includes(action) &&
          (args.some(productionTag) || words.some((word) => word.hasExpansion))
        )
          return production;
        if (
          domain === "api" &&
          prefix.args.some((arg) =>
            /(?:^|\/)(?:deployments|pulls|git\/refs)(?:\/|$)|(?:mergePullRequest|createPullRequest|updatePullRequest|createDeployment)/.test(
              arg,
            ),
          ) &&
          prefix.args.some((arg) =>
            /^(?:-X|--method(?:=|$)|-f|-F|--(?:raw-)?field(?:=|$)|--input(?:=|$))/.test(arg),
          ) &&
          !prefix.args.some((arg) => /^(?:GET|--method=GET|-XGET)$/.test(arg))
        )
          return "子任务无法证明 GH API 写入的交付目标安全。";
      }
      if (git && ["merge", "pull"].includes(git.subcmd) && !git.subArgs.includes("-h")) {
        const unknown = "子任务无法确定 Git 合并的目标分支。";
        const changedOrMissingTarget =
          unknown +
          "目标可能尚未创建或已被同一命令链前序操作改变。请先单独完成检出或 worktree 创建，再单独执行合并或拉取。";
        if (
          changedTarget ||
          !cwd ||
          git.hasUnsafeGlobalOverride ||
          git.configs.length ||
          words.some(
            (word) => word.hasExpansion || /^(?:GIT_[A-Z0-9_]+|HOME|XDG_CONFIG_HOME)=/.test(word.value),
          )
        )
          return changedTarget || !cwd ? changedOrMissingTarget : unknown;
        const current = runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], 1000);
        if (current.code !== 1 && !current.stdout) return changedOrMissingTarget;
        const branch = current.stdout.replace(/\n$/, "");
        if (branch) {
          const protectedTarget = "子任务不能合并到主分支：" + displayBranch(branch);
          if (childProtectedBranch(branch, protected_branches)) return protectedTarget;
          const proof = proveCheckoutDefaultBranch(cwd, deadline - Date.now());
          if (proof.status !== "ok") return defaultBranchDenial(proof, "合并", [branch]);
          if (branch === proof.branch) return protectedTarget;
        }
      }
      if (git?.subcmd === "push" && changedTarget) return "子任务须在独立命令中核对并推送安全的分支。";
      if (
        git?.subcmd === "tag" &&
        !git.subArgs.some((arg) =>
          /^(?:-[lnv]|--(?:list|verify|contains|points-at|merged|no-merged)(?:=|$))/.test(arg),
        ) &&
        git.subArgs.some(productionTag)
      )
        return production;
      if (
        prefix.bin === "kubectl" &&
        !readKube.has(kubeOperation(prefix.args)) &&
        prefix.args.some((arg) => /(?:^|[-=/])prod(?:uction)?(?:$|[-/])/.test(arg))
      )
        return production;
      const argv = [prefix.bin, ...prefix.args];
      const delivery = configured.find((command) => command.argv.every((arg, i) => arg === argv[i]));
      if (delivery) return delivery.fat ? "子任务必须通过获批交付路径运行 FAT 动作。" : production;
    }
    if (
      git &&
      ["checkout", "switch", "symbolic-ref", "config", "remote", "branch", "update-ref"].includes(git.subcmd)
    )
      changedTarget = true;
    if (
      prefix.bin &&
      ["export", "unset", "readonly", "set"].includes(prefix.bin) &&
      prefix.args.some((arg) => /^(?:GIT_|GH_|HOME(?:=|$)|XDG_CONFIG_HOME(?:=|$))/.test(arg))
    )
      changedTarget = true;
  }
  return null;
}
