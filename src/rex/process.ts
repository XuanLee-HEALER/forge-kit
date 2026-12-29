import { localWorkbenchDirectory, terminalDirectoryPath } from "./paths";
import { isCodexDaemonAncestry } from "./process-identity";
import { parseRexObject, runRex } from "./process-cli";
import { daemonTargets } from "./session-target";

export { type RexResult, parseRexObject, runRex } from "./process-cli";

/** Reject explicitly remote server endpoints for local process evidence. */
export function localRexServer(): boolean {
  const server = process.env.REX_SERVER;
  // The local Rex CLI exports a Unix socket endpoint in its terminal environment.
  return !server || server === "local" || /^unix:(?:\/\/)?\/(?!\/)/.test(server);
}

/** An identified daemon may ask from a verified local cwd even without an inherited Rex block. */
export function daemonAskContext(cwd: unknown, deadline: number): boolean {
  return Boolean(
    localRexServer() &&
      localWorkbenchDirectory(cwd) &&
      Date.now() < deadline &&
      isCodexDaemonAncestry(Math.min(250, deadline - Date.now())),
  );
}

/** Route local questions with stale selectors to a uniquely verified foreground Codex, when available. */
export function rexActionArgs(action: string, args: object, deadline = Date.now() + 1200): string[] {
  const block = process.env.REX_BLOCK;
  let selectors = block ? ["--block", block] : [];
  if (localRexServer() && (action === "forge_ask_pick" || action === "forge_ask_input") && "cwd" in args) {
    const local = localWorkbenchDirectory(args.cwd);
    if (local) {
      let omitBlock = daemonAskContext(local.cwd, deadline);
      if (!omitBlock && block && /^[a-zA-Z0-9_:-]{1,200}$/.test(block)) {
        const pwd = parseRexObject(
          runRex(["block", "call", "-b", block, "pwd"], Math.min(250, deadline - Date.now())),
        );
        const foreground = parseRexObject(
          runRex(["block", "call", "-b", block, "process"], Math.min(250, deadline - Date.now())),
        );
        if (pwd && foreground) {
          try {
            const observed = localWorkbenchDirectory(terminalDirectoryPath(pwd, foreground));
            omitBlock = observed?.root !== local.root;
          } catch {
            // Unavailable terminal observations cannot prove a different workbench.
          }
        }
      }
      if (omitBlock) {
        const targets = daemonTargets(local.root, deadline);
        selectors = targets?.length === 1 ? ["-s", targets[0].selector, "-b", targets[0].block] : [];
      }
    }
  }
  return ["do", action, "--args", JSON.stringify(args), "--json", ...selectors];
}

export function inRex(): boolean {
  return Boolean(
    process.env.REX_BLOCK || process.env.REX_SESSION || process.env.TERM_PROGRAM?.toLowerCase() === "rex",
  );
}
