import {
  finishBreakGlassCommand,
  handleBreakGlassPrompt,
  renderBreakGlassContext,
} from "../ledger/break-glass";
import { registerSession } from "../rex/sessions";
import { notifyRex } from "../rex/notify";
import { withNativePromptBinding } from "../rex/prompt-binding";
import { refreshHookAudits, runHookAuditRefresh } from "./audit-refresh";
import { verifiedPr } from "../ledger/delivery-plan/pr";
import { recordEvidence } from "../ledger/evidence/evidence";
import { redactSecrets } from "../shared/redact";
import { findWorkbenchRoot, loadWorkbenchConfig } from "../workbench/config";
import { getHeadAndParents, runGit, withinProcessDeadline } from "../git/git";
import { locateRepo } from "../workbench/locate-repo";
import {
  emitPostCompactMessage,
  emitSessionStartContext,
  emitUserPromptSubmitContext,
  extractResponseExitCode,
  extractResponseText,
  extractShellAuditExitCode,
  extractShellCommand,
  extractToolWorkdir,
  readHookStdinStrict,
  type CodexHookInput,
} from "../hook-protocol/hook-io";
import { logHookError } from "./diagnostics";
import { readHookMemory } from "./memory-context";
import { formatCompactSessionContext, formatPostCompactMessage } from "./post-compact";
import { handleUserPromptRunbookDirectives } from "./runbook-prompt";
import type { CapturedEvidence } from "./types";
import { Ledger } from "../ledger/store";
import {
  extractGhPrSubcommand,
  parseGhPrCreateArgs,
  parseGhRepoSpec,
  parseGitRemoteRepo,
} from "../command-analysis/gh-remote";
import { qualifyGhRepoSpec } from "../workbench/gh-host";
import { extractGitSubcommand, resolveGitDirFlags } from "../git/git-cmd";
import type { ShellWord } from "../command-analysis/shell-words";
import {
  evidenceShellCalls,
  resolveCdTarget,
  splitLeadingEnv,
  unwrapShellPrefix,
} from "../command-analysis/shell";

function diffPathGlobs(
  words: ShellWord[],
  args: string[],
  git: NonNullable<ReturnType<typeof extractGitSubcommand>>,
): boolean {
  const prefix = unwrapShellPrefix(args);
  if (
    prefix.bin !== "git" ||
    prefix.ambiguous ||
    git.hasUnsafeGlobalOverride ||
    git.configs.length ||
    prefix.effective("GIT_EXTERNAL_DIFF")
  )
    return false;
  const firstOperand = words.length - git.subArgs.length;
  const separator = git.subArgs.indexOf("--");
  const options = separator < 0 ? git.subArgs : git.subArgs.slice(0, separator);
  if (
    options.some((arg) => {
      const flag = arg.split("=", 1)[0];
      return (
        flag.length > 2 && ["--output", "--ext-diff", "--textconv"].some((name) => name.startsWith(flag))
      );
    })
  )
    return false;
  return words.every((word, index) => {
    if (!word.hasExpansion) return true;
    if (!word.pathnameExpansion || index < firstOperand) return false;
    // A glob before -- must have a literal prefix that keeps matches out of option position.
    return (separator >= 0 && index - firstOperand > separator) || /^[^*?\[\-]/.test(word.value);
  });
}

export function classifyPostToolEvidence(
  cmd: string,
  workdir: string,
  exitCode: number | null,
  outputText: string,
): CapturedEvidence[] {
  if (exitCode === null) return [];
  const segments = evidenceShellCalls(cmd);
  if (!segments) return [];
  const results: CapturedEvidence[] = [];
  const passed = exitCode === 0;
  // Attribute the observed HEAD only across literal, read-only suffixes.
  while (passed && segments.length > 1) {
    const lastCall = segments.at(-1)!;
    if (lastCall.redirected || lastCall.words.some((word) => word.hasExpansion)) break;
    const tail = lastCall.words.map((word) => word.value);
    const last = extractGitSubcommand(tail);
    const { bin } = unwrapShellPrefix(tail);
    if (
      !(
        bin === "echo" ||
        bin === "true" ||
        (bin === "git" && last && ["status", "log", "rev-parse"].includes(last.subcmd))
      )
    )
      break;
    segments.pop();
  }
  let curDir = workdir;
  let prevDir: string | null = null;
  for (let segIdx = 0; segIdx < segments.length; segIdx++) {
    const { raw: seg, words: metaToks, redirected } = segments[segIdx];
    if (!metaToks.length) continue;
    const toks = metaToks.map((t) => t.value);
    const git = extractGitSubcommand(toks);
    const isEarlier = segIdx !== segments.length - 1;
    if (
      metaToks.some((word) => word.hasExpansion) &&
      !(passed && isEarlier && !redirected && git?.subcmd === "diff" && diffPathGlobs(metaToks, toks, git))
    )
      return [];
    if (splitLeadingEnv(metaToks).cmdToks[0] === "cd") {
      const nextDir = resolveCdTarget(curDir, prevDir, metaToks);
      if (!nextDir) return [];
      prevDir = curDir;
      curDir = nextDir;
      continue;
    }

    if (isEarlier) {
      if (
        passed &&
        git &&
        unwrapShellPrefix(toks).bin === "git" &&
        ["add", "diff", "status"].includes(git.subcmd)
      )
        continue;
      return [];
    }
    if (git?.subcmd === "commit" && passed) {
      const prefix = unwrapShellPrefix(toks);
      if (
        git.hasUnsafeGlobalOverride ||
        git.subArgs.some((a) => /^(--dry-run|--short|--porcelain(?:=.*)?|--long|--help)$/.test(a))
      )
        continue;
      if (prefix.effective("GIT_DIR") || prefix.effective("GIT_WORK_TREE")) continue;
      if (prefix.bin !== "git" || prefix.ambiguous || prefix.dirs.some((d) => /[$`]/.test(d))) continue;
      const baseDir = resolveGitDirFlags(curDir, prefix.dirs, true);
      if (!baseDir) continue;
      const targetDir = resolveGitDirFlags(baseDir, git.gitDirFlags, false);
      if (!targetDir) continue;
      results.push({
        kind: "commit",
        status: "pass",
        summary: redactSecrets(seg).slice(0, 160),
        targetDir,
      });
      continue;
    }

    // 1b. gh pr create / gh pr new (standalone non-cd segment; unified pflag parser; verify PR URL & origin parity on pass!)
    const gh = extractGhPrSubcommand(toks);
    if (gh && (gh.subcmd === "create" || gh.subcmd === "new")) {
      if (gh.prefix.bin !== "gh" || gh.prefix.ambiguous || gh.prefix.dirs.some((dir) => /[$`]/.test(dir)))
        continue;
      const targetDir = resolveGitDirFlags(curDir, gh.prefix.dirs, true);
      if (!targetDir) continue;
      const parsedGh = parseGhPrCreateArgs(gh.subArgs);
      if (parsedGh.parseError || parsedGh.help || parsedGh.dryRun || parsedGh.web) {
        continue;
      }
      // Per `gh pr create --help`:
      // - On exit 0, require an actual created PR URL in output (and verify its repo against origin).
      // - When `--attach` is used and some attachments fail to upload, `gh` STILL creates the PR,
      //   prints the new PR URL, and exits non-zero -> treat that as `pr/pass` (still verified via prUrlRepoSpec)!
      // Require a STANDALONE PR URL line so error messages mentioning a URL (e.g. `open https://.../pull/42: no such file`)
      // NEVER fabricate `pr/pass`!
      const urlMatch = outputText.match(
        /^[ \t]*https?:\/\/([^/\s]+)\/([^/\s]+)\/([^/\s]+)\/pull\/\d+[ \t\r]*$/im,
      );
      const prCreatedWithPartialAttachFail =
        !passed && parsedGh.hasAttach && Boolean(urlMatch) && !/already exists/i.test(outputText);
      const prSucceeded = passed || prCreatedWithPartialAttachFail;

      let prUrlRepoSpec: string | null = null;
      if (prSucceeded) {
        if (!urlMatch) continue;
        prUrlRepoSpec = urlMatch[0].trim().replace(/\/pull\/\d+$/i, "");
      }

      const host = gh.prefix.effective("GH_HOST").toLowerCase();
      const spec = parsedGh.repo ?? (gh.prefix.effective("GH_REPO") || null);
      const targetRepoSpec = spec ? qualifyGhRepoSpec(spec, gh.prefix.effective, targetDir) : null;
      const prHead = parsedGh.head;
      let targetBranch: string | null = null;
      let targetOwner: string | null = null;
      if (prHead) {
        if (prHead.includes(":")) {
          const [owner, ...restParts] = prHead.split(":");
          targetOwner = owner || null;
          targetBranch = restParts.join(":").replace(/^refs\/heads\//, "") || null;
        } else {
          targetBranch = prHead.replace(/^refs\/heads\//, "");
        }
      }
      results.push({
        kind: "pr",
        status: prSucceeded ? "pass" : "fail",
        summary: prCreatedWithPartialAttachFail
          ? `${redactSecrets(seg).slice(0, 120)} (PR created; partial attachment failure)`
          : redactSecrets(seg).slice(0, 160),
        targetDir,
        targetBranch,
        targetOwner,
        targetRepoSpec,
        targetHost: targetRepoSpec ? null : host || null,
        prUrlRepoSpec,
        prUrl: urlMatch?.[0].trim(),
        ghEnv: Object.fromEntries(
          ["GH_HOST", "GH_REPO", "GH_CONFIG_DIR"].map((k) => [k, gh.prefix.effective(k)]),
        ),
      });
      continue;
    }
  }

  return results;
}

function ledgerHook(
  workbenchRoot: string,
  input: CodexHookInput,
): {
  sessionContext?: string;
  compactMessage?: string;
  userPromptContext?: string;
  recorded: number;
} {
  const evName = input.hook_event_name ?? "";
  if (evName === "UserPromptSubmit") {
    notifyRex("working");
    const userPromptContext = withNativePromptBinding(
      workbenchRoot,
      input,
      (check) =>
        handleBreakGlassPrompt(workbenchRoot, input, check) ??
        handleUserPromptRunbookDirectives(workbenchRoot, input, check),
    );
    return { userPromptContext, recorded: 0 };
  }

  if (evName === "SessionStart") {
    try {
      registerSession(workbenchRoot, input);
    } catch {
      logHookError(workbenchRoot, "SessionStart Rex session registration failed");
    }
  }
  const focus = { sessionId: input.session_id, cwd: input.cwd };
  if (evName === "PostCompact" || (evName === "SessionStart" && input.source === "compact")) {
    let ledgerEnabled = false;
    try {
      ledgerEnabled = loadWorkbenchConfig(workbenchRoot).ledger.enabled;
    } catch {
      logHookError(workbenchRoot, `${evName} configuration read failed`);
    }
    let emergencyContext = "";
    try {
      emergencyContext = renderBreakGlassContext(workbenchRoot, input);
    } catch {
      logHookError(workbenchRoot, `${evName} emergency state read failed`);
    }
    const options = { ...focus, emergencyContext };
    return evName === "PostCompact"
      ? { compactMessage: formatPostCompactMessage(workbenchRoot, ledgerEnabled, options), recorded: 0 }
      : { sessionContext: formatCompactSessionContext(workbenchRoot, ledgerEnabled, options), recorded: 0 };
  }
  // Non-shell tool results need neither emergency receipts nor development evidence.
  if (evName === "PostToolUse") {
    const prDeadline = Date.now() + 2500;
    const cmd = extractShellCommand(input);
    if (!cmd) return { recorded: 0 };
    const workdir = extractToolWorkdir(input);
    if (
      finishBreakGlassCommand(
        workbenchRoot,
        input,
        cmd,
        workdir,
        extractShellAuditExitCode(input.tool_response),
      )
    )
      return { recorded: 0 };
    const cfg = loadWorkbenchConfig(workbenchRoot);
    if (!cfg.ledger.enabled) return { recorded: 0 };
    const registeredRepos = new Set(cfg.repos);
    if (registeredRepos.size === 0) return { recorded: 0 };

    const outputText = extractResponseText(input.tool_response);
    const items = classifyPostToolEvidence(
      cmd,
      workdir,
      extractResponseExitCode(input.tool_response),
      outputText,
    );
    if (items.length === 0) return { recorded: 0 };

    const ledger = new Ledger(workbenchRoot, {
      onMemoryRefreshError: (stage) => logHookError(workbenchRoot, `PostToolUse memory ${stage} failed`),
    });
    try {
      let recorded = 0;
      for (const [idx, item] of items.entries()) {
        const loc = locateRepo(workbenchRoot, item.targetDir);
        if (!loc || !registeredRepos.has(loc.repo)) continue;

        // Verify explicit `-R` / `--repo` AND created PR URL repo match current repo's origin (host/owner/repo)
        if (item.targetRepoSpec || item.prUrlRepoSpec || item.targetHost) {
          const originUrl = runGit(loc.checkoutDir, ["remote", "get-url", "origin"], 3000).stdout.trim();
          const originId = parseGitRemoteRepo(originUrl);
          if (item.targetHost && item.targetHost !== originId?.host) continue;
          const specs = [item.targetRepoSpec, item.prUrlRepoSpec].filter((v): v is string => !!v);
          if (
            specs.some((spec) => {
              const id = parseGhRepoSpec(spec);
              return (
                !id ||
                !originId ||
                id.host !== originId.host ||
                id.owner !== originId.owner ||
                id.repo !== originId.repo
              );
            })
          )
            continue;
        }

        // Resolve explicit target branch (e.g. `gh pr create --head feat/other`) instead of current checkout
        let effectiveBranch = loc.branch;
        let effectiveDetached = loc.isDetached;
        let effectiveSha = loc.headSha;
        if (item.targetBranch) {
          if (item.targetOwner) {
            const originUrl = runGit(loc.checkoutDir, ["remote", "get-url", "origin"], 3000).stdout.trim();
            const originId = parseGitRemoteRepo(originUrl);
            if (!originId || originId.owner !== item.targetOwner.toLowerCase()) {
              // Cross-fork owner mismatch -> do not misattribute to local repo branch
              continue;
            }
          }
          const rev = runGit(
            loc.checkoutDir,
            ["rev-parse", "--verify", `refs/heads/${item.targetBranch}`],
            3000,
          );
          if (rev.code !== 0 || !rev.stdout.trim()) continue;
          const localBranchSha = rev.stdout.trim();
          // If origin/<branch> exists locally and has diverged from local branch, do not record PR pass on stale SHA
          const remoteRev = runGit(
            loc.checkoutDir,
            ["rev-parse", "--verify", `refs/remotes/origin/${item.targetBranch}`],
            3000,
          );
          if (remoteRev.code === 0 && remoteRev.stdout.trim() && remoteRev.stdout.trim() !== localBranchSha) {
            continue;
          }
          effectiveBranch = item.targetBranch;
          effectiveDetached = false;
          effectiveSha = localBranchSha;
        } else if (item.kind === "pr" && !effectiveDetached && effectiveSha) {
          const remoteRev = runGit(
            loc.checkoutDir,
            ["rev-parse", "--verify", `refs/remotes/origin/${effectiveBranch}`],
            3000,
          );
          if (remoteRev.code === 0 && remoteRev.stdout.trim() && remoteRev.stdout.trim() !== effectiveSha) {
            continue;
          }
        }

        // If committing on an exempted branch, bind resulting HEAD SHA to the exemption!
        if (item.kind === "commit" && !effectiveDetached && effectiveSha) {
          const ex = ledger.findActiveExemption(loc.repo, effectiveBranch);
          if (ex && !ex.head_sha) {
            ledger.bindExemptionHeadSha(ex.id, effectiveSha);
          }
        }

        const openTasks = effectiveDetached
          ? ledger.findOpenTasksByRepoCommits(loc.repo, getHeadAndParents(loc.checkoutDir))
          : ledger.findOpenTasksByRepoBranch(loc.repo, effectiveBranch);
        if (openTasks.length !== 1) continue;
        if (item.kind === "pr" && item.status === "pass") {
          if (!item.prUrl || effectiveDetached || !effectiveSha) continue;
          try {
            const pr = withinProcessDeadline(prDeadline, () =>
              verifiedPr(loc.checkoutDir, effectiveBranch, effectiveSha!, item.prUrl!, {
                ...process.env,
                ...item.ghEnv,
              }),
            );
            item.meta = { pr_url: pr.url, pr_head_oid: pr.headRefOid };
          } catch {
            continue;
          }
        }
        recordEvidence(
          ledger,
          {
            source: "hook",
            task_id: openTasks[0].task_id,
            kind: item.kind,
            status: item.status,
            summary: item.summary,
            repo: loc.repo,
            branch: effectiveDetached ? null : effectiveBranch,
            sha: effectiveSha,
            meta: item.meta,
            actor: "hook",
            session_id: input.session_id ?? null,
            tool_use_id: input.tool_use_id ? `${input.tool_use_id}:${idx}` : null,
          },
          item.kind === "commit" && item.status === "pass" ? { kind: "commit" } : undefined,
        );
        recorded++;
      }
      return { recorded };
    } finally {
      ledger.closeDb();
    }
  }

  if (evName === "SessionStart" && loadWorkbenchConfig(workbenchRoot).ledger.enabled) {
    const summary = readHookMemory(workbenchRoot, focus);
    return { sessionContext: summary || undefined, recorded: 0 };
  }

  return { recorded: 0 };
}

/** Dispatch the passive hook without preventing the underlying tool or session from proceeding. */
export function handleLedgerHook(
  workbenchRoot: string,
  input: CodexHookInput,
): ReturnType<typeof ledgerHook> {
  try {
    return ledgerHook(workbenchRoot, input);
  } catch {
    const event = input.hook_event_name;
    const label =
      event === "SessionStart" ||
      event === "PostCompact" ||
      event === "PostToolUse" ||
      event === "UserPromptSubmit"
        ? event
        : "Ledger";
    logHookError(workbenchRoot, `${label} hook failed`);
    return { recorded: 0 };
  }
}

export async function runLedgerHookCli(refreshOnly = false): Promise<void> {
  let root = process.cwd();
  let stage = "working directory";
  try {
    root = findWorkbenchRoot();
    stage = "stdin read";
    const parsed = await readHookStdinStrict();
    if (!parsed.ok) {
      logHookError(root, "Invalid hook stdin JSON");
      return;
    }
    if (!parsed.input) return;
    stage = "working directory";
    root = findWorkbenchRoot(parsed.input.cwd);
    if (refreshOnly) return await runHookAuditRefresh(root, parsed.input);
    stage = "output";
    const res = handleLedgerHook(root, parsed.input);
    if (res.sessionContext) emitSessionStartContext(res.sessionContext);
    if (res.compactMessage) emitPostCompactMessage(res.compactMessage);
    if (res.userPromptContext) emitUserPromptSubmitContext(res.userPromptContext);
    refreshHookAudits(root, parsed.input);
  } catch {
    logHookError(root, `Ledger hook ${stage} failed`);
  }
}
