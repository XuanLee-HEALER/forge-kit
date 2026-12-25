import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

test("R5 / T04-2: subtask selection requests sufficient time for the parent chooser", () => {
  const skill = readFileSync(join(kit, "core/.agents/skills/subtask/SKILL.md"), "utf8");
  const commands = [...skill.matchAll(/rex do forge_select_parent[^\x60\n]*/g)];
  expect(commands.length).toBeGreaterThan(0);
  for (const [command] of commands) {
    const timeout = /--timeout\s+(\d+)ms\b/.exec(command);
    expect(Number(timeout?.[1])).toBeGreaterThan(300_000);
  }
});
