import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const kit = join(import.meta.dir, "../..");

test.each([true, false])("structure checker handles TypeScript sys case sensitivity %s", (caseSensitive) => {
  const root = mkdtempSync(join(tmpdir(), "forge-structure-host-"));
  try {
    const write = (path: string, contents: string) => {
      const target = join(root, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, contents);
    };
    write("tsconfig.json", '{"compilerOptions":{"moduleResolution":"bundler","module":"Preserve"}}');
    // Inject the system's boolean inside the checker process without mutating the
    // shared test runner or requiring a physical case-sensitive volume.
    const tsModule = join(kit, "node_modules/typescript/lib/typescript.js");
    write(
      "host-preload.ts",
      `import ts from ${JSON.stringify(tsModule)};\nts.sys.useCaseSensitiveFileNames = ${caseSensitive};\n`,
    );
    write(
      "src/alpha/api.ts",
      "/** @deprecated Use modern. */\nexport const old = 1;\nexport const modern = 1;\n",
    );
    write("src/beta/read.ts", 'import { old } from "../alpha/api";\nexport const value = old;\n');
    write("src/alpha/other.ts", 'export { value } from "../beta/read";\n');
    const run = () => {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "--preload",
          join(root, "host-preload.ts"),
          join(kit, "scripts/check-structure.ts"),
        ],
        { cwd: root },
      );
      return { code: result.exitCode, stderr: result.stderr.toString() };
    };
    const invalid = run();
    expect(invalid.code, invalid.stderr).toBe(1);
    expect(invalid.stderr).toMatch(/src\/beta\/read\.ts:2:[0-9]+: TS6385:/);
    expect(invalid.stderr).toMatch(
      /Circular top-level module dependency: (alpha -> beta -> alpha|beta -> alpha -> beta)/,
    );
    expect(invalid.stderr).not.toContain("Circular source dependency:");

    write("src/beta/read.ts", 'import { modern } from "../alpha/api";\nexport const value = modern;\n');
    write("src/alpha/other.ts", "export {};\n");
    const valid = run();
    expect(valid.code, valid.stderr).toBe(0);
    expect(valid.stderr).toBe("");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
