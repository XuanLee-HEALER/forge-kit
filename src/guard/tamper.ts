import { forgeCallArgs } from "./forge-call";
import { resolve } from "node:path";
import type { WorkbenchConfig } from "../workbench/config";
import { extractShellCommand, extractToolWorkdir, type CodexHookInput } from "../hook-protocol/hook-io";
import { inspectShell } from "../command-analysis/shell-ast";
import { canonicalizeMaybePath } from "../shared/path";
import { writeTargets } from "./write-targets";

/** Protect policy and ledger state before considering any ordinary or emergency permission. */
export function checkLedgerTamper(
  workbenchRoot: string,
  input: CodexHookInput,
  cfg: WorkbenchConfig,
  commands = inspectShell(extractShellCommand(input) ?? "", extractToolWorkdir(input)),
  targets = writeTargets(input, commands),
  emergencyActive = false,
): string | null {
  const policy = canonicalizeMaybePath(resolve(workbenchRoot, ".workbench/ship-policy.yaml"));
  const ledger = canonicalizeMaybePath(resolve(workbenchRoot, ".workbench/ledger"));
  for (const path of targets) {
    if (path === "/" || path === policy || policy.startsWith(path + "/"))
      return "ship-policy.yaml requires an operator edit.";
    if (
      (cfg.guard.block_ledger_direct_edits || emergencyActive) &&
      (path === ledger || path.startsWith(ledger + "/") || ledger.startsWith(path + "/"))
    )
      return "物理保险丝：禁止直接修改 .workbench/ledger/ 下的账本文件，请使用 forge ledger CLI。";
  }
  if (cfg.guard.block_ledger_direct_edits || emergencyActive) {
    const hookFile = (path: string) => /(?:^|\/)ledger-hook(?:\.[jt]s)?$/.test(path);
    for (const call of commands) {
      const {
        prefix: { bin, args },
        stdin,
      } = call;
      const interpreter = ["bun", "node", "sh", "bash", "dash", "zsh"].includes(bin ?? "");
      const source = stdin.producer?.prefix;
      const dispatchesHook =
        (bin === "forge" && args[0] === "ledger-hook") ||
        (emergencyActive && forgeCallArgs(workbenchRoot, call)?.[0] === "ledger-hook");
      const runsHookFile =
        interpreter &&
        (args.some(hookFile) ||
          (stdin.redirect?.target && hookFile(stdin.redirect.target.value)) ||
          (source?.bin === "cat" && source.args.some(hookFile)));
      if (dispatchesHook || hookFile(bin ?? "") || runsHookFile)
        return "物理保险丝：禁止通过 Shell 直接调用 ledger-hook。";
    }
  }
  return null;
}
