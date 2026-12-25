import { spawnSync } from "node:child_process";

export type RexResult = { status: "ok"; stdout: string } | { status: "no_cli" | "timeout" | "failed" };

/** Use the caller's terminal when it is known; never substitute a focused block for a stale ID. */
export function rexActionArgs(action: string, args: object): string[] {
  return [
    "do",
    action,
    "--args",
    JSON.stringify(args),
    "--json",
    ...(process.env.REX_BLOCK ? ["--block", process.env.REX_BLOCK] : []),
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
