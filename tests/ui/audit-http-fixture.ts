import { expect } from "bun:test";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

const cli = join(kit, "src/bin/cli.ts");

/** Run the real Forge command tree in the fixture instance, optionally pinning Date.now for cost. */
export function auditCommand<T>(
  root: string,
  env: Record<string, string>,
  args: string[],
  preload?: string,
): T {
  const result = Bun.spawnSync([process.execPath, ...(preload ? ["--preload", preload] : []), cli, ...args], {
    cwd: root,
    env,
    timeout: 8000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString()) as T;
}
