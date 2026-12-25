import { afterAll, beforeAll, expect } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseCLI } from "./historical-kit";
import { kit, sandbox } from "./sandbox";

export const verificationModes = ["source", "release"] as const;
export type VerificationMode = (typeof verificationModes)[number];

/** Build one isolated distribution per suite, then select the actual Bun CLI entry for each run. */
export function verificationEntry(existing?: () => string) {
  let release: ReturnType<typeof sandbox>;
  let bundle: string;
  beforeAll(() => {
    if (!existing) release = sandbox();
    const executable = existing ? existing() : releaseCLI(release);
    const candidate = dirname(dirname(executable));
    expect(readdirSync(candidate).sort()).toEqual([
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "bin",
      "core",
      "dist",
      "kit.toml",
      "package.json",
      "templates",
    ]);
    const files = readdirSync(join(candidate, "dist"), { withFileTypes: true });
    expect(files.map((entry) => [entry.name, entry.isFile()]).sort()).toEqual([
      [".docs-output.json", true],
      ["cli.js", true],
      ["docs", false],
      ["ui", false],
      ["ui-server.js", true],
    ]);
    bundle = join(candidate, "dist/cli.js");
  }, 45_000);
  afterAll(() => release?.cleanup());

  return (mode: VerificationMode, root: string) => {
    const marker = join(root, "unexpected-runtime-build");
    if (mode === "source") {
      expect(existsSync(join(root, "dist/cli.js"))).toBe(false);
      return {
        argv: [process.execPath, join(kit, "src/bin/cli.ts")],
        check: () => expect(existsSync(join(root, "dist/cli.js"))).toBe(false),
      };
    }

    // Place the probe in the fixture. The distribution directory contains only shipped assets.
    const preload = join(root, "reject-runtime-build.ts");
    writeFileSync(
      preload,
      `import {writeFileSync} from "node:fs";
       Bun.build = () => {
         writeFileSync(${JSON.stringify(marker)}, "runtime build attempted");
         throw new Error("Unexpected runtime Bun.build");
       };`,
    );
    return {
      argv: [process.execPath, "--preload", preload, bundle],
      check: () => expect(existsSync(marker)).toBe(false),
    };
  };
}
