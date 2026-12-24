import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { bootstrap, sandbox } from "../helpers/sandbox";

for (const entry of ["src/bin/cli.ts", "dist/cli.js"]) {
  test(`G02 launcher resolves relative, absolute and mixed PATH links for ${entry}`, () => {
    const s = sandbox();
    try {
      const root = join(s.root, "root with spaces");
      const script = join(root, "bin/forge");
      const target = join(root, entry);
      mkdirSync(dirname(script), { recursive: true });
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(bootstrap, script);
      chmodSync(script, 0o755);
      writeFileSync(
        target,
        "console.log(JSON.stringify({entry: import.meta.path, args: process.argv.slice(2)}));\nprocess.exit(Number(process.argv[2]));\n",
      );
      const intermediate = join(s.root, "link dir", "launcher");
      mkdirSync(dirname(intermediate));
      symlinkSync(relative(dirname(intermediate), script), intermediate);
      const args = ["17", "argument with spaces", "--flag"];
      const check = (command: string) => {
        const result = s.run([command, ...args]);
        expect(result.code, result.err).toBe(17);
        expect(JSON.parse(result.out)).toEqual({ entry: realpathSync(target), args });
      };
      check(script);
      for (const [name, link] of [
        ["relative", relative(s.bin, script)],
        ["absolute", script],
        ["mixed", intermediate],
      ] as const) {
        symlinkSync(link, join(s.bin, name));
        check(name);
      }
    } finally {
      s.cleanup();
    }
  });
}

test("G02 real CLI help and invalid command keep exit behavior through a PATH link", () => {
  const s = sandbox();
  try {
    const entry = join(s.bin, "forge");
    symlinkSync(bootstrap, entry);
    expect(s.env.PATH.split(delimiter)[0]).toBe(s.bin);
    const help = s.run(["forge", "--help"]);
    expect(help.code, help.err).toBe(0);
    expect(help.out).toContain("Usage:");
    const invalid = s.run(["forge", "not-a-real-command"]);
    expect(invalid.code).not.toBe(0);
    expect(invalid.err).toMatch(/unknown command.*not-a-real-command/i);
  } finally {
    s.cleanup();
  }
});
