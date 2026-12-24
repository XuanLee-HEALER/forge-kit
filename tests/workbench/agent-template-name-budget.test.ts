import { expect, test } from "bun:test";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

test.each([
  ["ASCII", "w".repeat(225)],
  ["Chinese", "工作台".repeat(25)],
])("Q2 installs AGENTS.md for %s names at the previous UTF-8 byte limit", (_encoding, name) => {
  const s = sandbox();
  try {
    // The 7792-byte baseline included an 18-byte placeholder and allowed at most 7999 rendered bytes.
    expect(Buffer.byteLength(name)).toBe(225);
    const result = s.run([
      process.execPath,
      join(kit, "src/bin/cli.ts"),
      "init",
      s.work,
      "--name",
      name,
      "--no-ui-register",
    ]);
    expect(result.code, result.out + result.err).toBe(0);
    const agents = s.read("AGENTS.md");
    expect(agents.split("\n")[0]).toBe(`# ${name} 工作台`);
    expect(Buffer.byteLength(agents)).toBeLessThan(8000);
  } finally {
    s.cleanup();
  }
});
