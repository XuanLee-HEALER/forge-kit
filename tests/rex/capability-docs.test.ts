import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

test("R4 / T02-5: health guidance distinguishes optional native attempts from confirmed Guard routing", () => {
  const guide = readFileSync(join(kit, "docs/src/03-control-plane/rex.md"), "utf8");
  const skills = ["grill", "feature", "bugfix", "subtask", "ship", "review"].map((skill) =>
    readFileSync(join(kit, `core/.agents/skills/${skill}/SKILL.md`), "utf8"),
  );
  for (const document of [guide, ...skills]) {
    expect(document).toContain("ask_attemptable");
    expect(document).toContain("ask_available");
    expect(document).toContain("request_user_input");
    expect(document).toContain("request_user_input_async");
  }
  expect(guide).toContain("unverified");
});
