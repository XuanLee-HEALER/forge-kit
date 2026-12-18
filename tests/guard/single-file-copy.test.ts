import { expect, test } from "bun:test";
import { evaluatePreToolUse } from "../../src/guard/guard";
import { sandbox } from "../helpers/sandbox";

test("Guard allows expanded copy sources for fixed file destinations", () => {
  const s = sandbox();
  try {
    s.privateFile(".workbench/workbench.yaml", 'repos: ["."]\n');
    s.privateFile("out.txt", "original\n");
    s.privateFile("tests/frozen.test.ts", "fixture\n");
    const decision = (command: string) =>
      evaluatePreToolUse(s.work, {
        hook_event_name: "PreToolUse",
        cwd: s.work,
        tool_name: "Bash",
        tool_input: { command },
      });

    for (const command of [
      'cp -- "$src" ./out.txt',
      'cp -- "$src" ./missing.txt',
      "cp ~/fixture.txt ./new.txt",
    ])
      expect(decision(command), command).toBeNull();

    for (const command of ['cp -RT "$src" tests', 'cp "$src" tests/', 'cp fixture.txt "$dest"'])
      expect(decision(command), command).toContain("写入目标存在动态展开");
  } finally {
    s.cleanup();
  }
});
