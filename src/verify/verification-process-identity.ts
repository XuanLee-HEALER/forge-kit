import { spawnSync as processProbe } from "node:child_process";

export function verificationProcessIdentity(pid: number): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    throw error;
  }
  const result = processProbe("/bin/ps", ["-o", "stat=", "-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 1_000,
    env: { LC_ALL: "C" },
  });
  if (result.status === 1 && !result.stdout && !result.stderr) return;
  const [status, ...started] = result.stdout?.trim().split(/\s+/) ?? [];
  if (result.error || result.status !== 0 || !status || !started.length)
    throw new Error("Cannot identify verification process " + pid);
  return status.startsWith("Z") ? undefined : started.join(" ");
}
