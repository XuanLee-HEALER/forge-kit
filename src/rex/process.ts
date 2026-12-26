import { spawnSync } from "node:child_process";
import { localWorkbenchDirectory, terminalDirectoryPath } from "./paths";
import { isCodexDaemonAncestry } from "./process-identity";

export type RexResult = { status: "ok"; stdout: string } | { status: "no_cli" | "timeout" | "failed" };

function localRexServer(): boolean {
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

/** Only local questions may omit a proven stale inherited terminal selector. */
export function rexActionArgs(action: string, args: object, deadline = Date.now() + 700): string[] {
  const block = process.env.REX_BLOCK;
  let omitBlock = false;
  if (
    block &&
    localRexServer() &&
    (action === "forge_ask_pick" || action === "forge_ask_input") &&
    "cwd" in args
  ) {
    const local = localWorkbenchDirectory(args.cwd);
    if (local) {
      omitBlock = daemonAskContext(local.cwd, deadline);
      if (!omitBlock && /^[a-zA-Z0-9_:-]{1,200}$/.test(block)) {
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
    }
  }
  return [
    "do",
    action,
    "--args",
    JSON.stringify(args),
    "--json",
    ...(block && !omitBlock ? ["--block", block] : []),
  ];
}

/** Run a bounded Rex CLI invocation using argv, keeping its diagnostic output private. */
export function runRex(args: string[], timeout = 1000): RexResult {
  if (timeout <= 0) return { status: "timeout" };
  try {
    const result = spawnSync("rex", args, {
      encoding: "utf8",
      timeout,
      killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      return { status: code === "ENOENT" ? "no_cli" : code === "ETIMEDOUT" ? "timeout" : "failed" };
    }
    return result.status === 0 ? { status: "ok", stdout: result.stdout } : { status: "failed" };
  } catch {
    return { status: "failed" };
  }
}

export function inRex(): boolean {
  return Boolean(
    process.env.REX_BLOCK || process.env.REX_SESSION || process.env.TERM_PROGRAM?.toLowerCase() === "rex",
  );
}

export function parseRexObject(result: RexResult): Record<string, unknown> | null {
  if (result.status !== "ok") return null;
  try {
    const value = JSON.parse(result.stdout);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}
