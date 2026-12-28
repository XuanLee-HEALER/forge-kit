import type { Subprocess } from "bun";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { globalSkill, globalSkillStatus } from "./manage";
import { requireThat } from "./metadata";
import { probeCodex } from "./probe";
import { skillSource } from "./source";

/** Run the global skill commands without requiring a workbench. */
export async function skillCommand(
  action: "status" | "install",
  options: { json?: boolean; force?: boolean },
) {
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  let interrupted: string | undefined;
  let child: Subprocess | undefined;
  const interrupt = (signal: string) => {
    interrupted ??= signal;
    if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  };
  const checkSignal = () => requireThat(!interrupted, `Interrupted by ${interrupted}`);
  for (const signal of signals) process.on(signal, interrupt);
  try {
    let root = process.env.CODEX_HOME;
    if (!root) {
      try {
        await probeCodex(checkSignal, (value) => {
          child = value;
        });
      } catch (error) {
        checkSignal();
        throw new Error(
          `Cannot locate Codex environment: ${(error as Error).message}. Install a usable Codex CLI or set CODEX_HOME.`,
        );
      }
      root = join(process.env.HOME || homedir(), ".codex");
    }
    root = resolve(root);
    const path = join(root, "skills", "forge-kit", "SKILL.md");
    const { bytes, tag, paths } = skillSource();
    await Bun.sleep(0);
    checkSignal();
    const result =
      action === "status"
        ? await globalSkillStatus(root, paths, bytes, tag)
        : { status: await globalSkill(paths, bytes, tag, { root, force: options.force, checkSignal }) };
    await Bun.sleep(0);
    checkSignal();
    requireThat(result.status, "Failed to install global Codex Skill");
    const output = { ...result, path, tag };
    if (options.json) console.log(JSON.stringify(output));
    else
      console.log(
        `Codex Skill ${output.status}: ${path} (${tag})${"reason" in output ? ` — ${output.reason}` : ""}`,
      );
  } finally {
    for (const signal of signals) process.off(signal, interrupt);
  }
}
