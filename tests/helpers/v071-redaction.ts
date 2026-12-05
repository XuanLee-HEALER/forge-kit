import { expect } from "bun:test";
import type { Sandbox } from "./sandbox";

// Synthetic only. Match both distinctive fragments to catch partial disclosure.
export const redactionFragments = ["FixtureCanaryFirst79", "FixtureCanarySecond42"];
export const redactionCanary = "xoxb-" + redactionFragments.join("-");

export function commandSummary(s: Sandbox, command: string, oneline = false) {
  const result = Bun.spawnSync([s.forge, "cmdfmt", ...(oneline ? ["--oneline"] : [])], {
    cwd: s.work,
    env: s.env,
    timeout: 5000,
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command } })),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}
