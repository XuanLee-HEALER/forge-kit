import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { digest } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

const version = "0.13.19";
const manifest = JSON.parse(readFileSync(join(kit, "package.json"), "utf8"));

test("P01/P02/P03 license, synchronized manifests, and package metadata", () => {
  expect(digest(join(kit, "LICENSE"))).toBe(
    "b1f4919a312d4f33f129edc3f68794550bf1a4b2df12da3b1fdc842d1c441728",
  );
  expect(manifest).toMatchObject({
    version,
    private: true,
    bugs: { url: "https://github.com/XuanLee-HEALER/forge-kit/issues" },
    repository: { type: "git", url: "https://github.com/XuanLee-HEALER/forge-kit.git" },
    homepage: "https://xuanlee-healer.github.io/forge-kit/",
    license: "LicenseRef-MITNC-1.0",
    os: ["darwin"],
    engines: { bun: ">=1.4.4" },
    bin: { forge: "./bin/forge" },
  });
  expect(readFileSync(join(kit, "CHANGELOG.md"), "utf8")).toMatch(/^## \[0\.13\.19\]$/m);
  expect(manifest.description.trim().length).toBeGreaterThan(0);
  expect(manifest.keywords.length).toBeGreaterThan(0);
  expect(Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8"))).toMatchObject({
    kit: { version },
  });
});

test("C12 source files fit the engineering line budget", () => {
  const files = [...new Bun.Glob("src/**/*").scanSync({ cwd: kit, onlyFiles: true })];
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) {
    const lines = readFileSync(join(kit, file), "utf8").trimEnd().split("\n").length;
    expect(lines, file).toBeLessThanOrEqual(500);
  }
});

test("P02 check rejects missing, malformed, or inconsistent release versions", () => {
  const s = sandbox();
  try {
    mkdirSync(join(s.work, "scripts"));
    copyFileSync(join(kit, "scripts/check-version.ts"), join(s.work, "scripts/check-version.ts"));
    // Isolate the version gate while retaining the real public check script.
    const biome = s.privateFile("../bin/biome", "#!/bin/sh\nexit 0\n");
    chmodSync(biome, 0o755);
    s.privateFile("scripts/check-structure.ts", "export {};\n");
    for (const [pkg, installed, valid] of [
      [version, version, true],
      ["1.2.3", "1.2.3", true],
      ["1.2.3", version, false],
      [version, "1.2.3", false],
      [undefined, version, false],
      [version, undefined, false],
      ["abc", "abc", false],
    ] as const) {
      s.privateFile(
        "package.json",
        JSON.stringify({
          ...manifest,
          version: pkg,
          scripts: { ...manifest.scripts, typecheck: "true" },
        }),
      );
      s.privateFile("kit.toml", "[kit]\n" + (installed === undefined ? "" : `version = "${installed}"\n`));
      const result = s.run([process.execPath, "run", "check"]);
      if (valid) expect(result.code, result.out + result.err).toBe(0);
      else {
        expect(result.code, result.out + result.err).not.toBe(0);
        expect(result.err).toMatch(/version.*(?:check|missing|mismatch|release)/i);
      }
    }
  } finally {
    s.cleanup();
  }
});

test("P03 entry reports the release version on Darwin and rejects non-Darwin before runtime load", () => {
  const s = sandbox();
  try {
    const entry = join(kit, "bin/forge");
    expect(s.ok([entry, "--version"]).trim()).toBe(version);
    const uname = s.privateFile("../bin/uname", "#!/bin/sh\necho Linux\n");
    chmodSync(uname, 0o755);
    const marker = join(s.root, "unexpected-bun");
    const bun = s.privateFile("../bin/probe-bun", '#!/bin/sh\ntouch "$MARKER"\n');
    chmodSync(bun, 0o755);
    s.env.BUN_BIN = bun;
    s.env.MARKER = marker;
    const result = s.run([entry, "--version"]);
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toMatch(/macOS/i);
    expect(existsSync(marker)).toBe(false);
  } finally {
    s.cleanup();
  }
});
