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
  let root = process.env.CODEX_HOME;
  if (!root) {
    try {
      await probeCodex();
    } catch (error) {
      throw new Error(
        `Cannot locate Codex environment: ${(error as Error).message}. Install a usable Codex CLI or set CODEX_HOME.`,
      );
    }
    root = join(process.env.HOME || homedir(), ".codex");
  }
  root = resolve(root);
  const path = join(root, "skills", "forge-kit", "SKILL.md");
  const { bytes, tag, paths } = skillSource();
  const result =
    action === "status"
      ? await globalSkillStatus(root, paths, bytes, tag)
      : { status: await globalSkill(paths, bytes, tag, { root, force: options.force }) };
  requireThat(result.status, "Failed to install global Codex Skill");
  const output = { ...result, path, tag };
  if (options.json) console.log(JSON.stringify(output));
  else
    console.log(
      `Codex Skill ${output.status}: ${path} (${tag})${"reason" in output ? ` — ${output.reason}` : ""}`,
    );
}
