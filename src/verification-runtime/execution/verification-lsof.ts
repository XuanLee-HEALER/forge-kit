import { spawnSync, type SpawnSyncReturns } from "node:child_process";

export type LsofResult = Pick<SpawnSyncReturns<string>, "status" | "stdout" | "stderr" | "error" | "signal">;
export type LsofProbe = (args: string[]) => LsofResult | undefined;

const limitScript = `
limit=$(ulimit -S -n) || exit 2
case "$limit" in
  unlimited) ulimit -S -n 1024 || exit 2 ;;
  ''|*[!0-9]*) exit 2 ;;
  *) if [ "$limit" -gt 1024 ]; then ulimit -S -n 1024 || exit 2; fi ;;
esac
exec "$@"
`;

/** Run a bounded read-only probe, lowering only the probe child's inherited soft limit. */
export function verificationLsof(
  args: string[],
  locate: () => string | null = () => Bun.which("lsof", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" }),
  run: typeof spawnSync = spawnSync,
): LsofResult | undefined {
  try {
    const lsof = locate();
    if (!lsof) return;
    const result = run("/bin/sh", ["-c", limitScript, "--", lsof, ...args], {
      timeout: 1_000,
      encoding: "utf8",
    });
    if (typeof result.stdout !== "string" || typeof result.stderr !== "string") return;
    return result;
  } catch {
    // An unavailable probe cannot provide evidence of ownership or absence.
    return;
  }
}
