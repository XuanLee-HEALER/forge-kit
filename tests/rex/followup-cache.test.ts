import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { kit } from "../helpers/sandbox";
import { rexFixture } from "./fixture";

test("R7 / T07-2: runner and direct tests preserve offline dependencies and documentation tools inside isolated accounts", () => {
  const f = rexFixture();
  try {
    const cache = join(f.home, ".bun", "install", "cache");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "fixture-dependency"), "cached");
    const cargo = join(f.home, ".cargo", "bin");
    mkdirSync(cargo, { recursive: true });
    for (const name of ["mdbook", "mdbook-mermaid"]) {
      writeFileSync(join(cargo, name), "#!/bin/sh\necho fixture-doc-tool\n", { mode: 0o755 });
    }
    // A minimal project exercising the actual entry points avoids recursively running this suite.
    for (const file of [
      "bunfig.toml",
      "scripts/test-all.ts",
      "scripts/test-environment.ts",
      "scripts/test-suite-plan.ts",
      "scripts/test-suite-weights.ts",
      "scripts/test-suite-scheduling.ts",
      "tests/helpers/git-tool.ts",
      "tests/helpers/test-preload.ts",
    ]) {
      const dest = join(f.work, file);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(kit, file), dest);
    }
    symlinkSync(join(kit, "node_modules"), join(f.work, "node_modules"));
    f.privateFile(
      "tests/probe.test.ts",
      `
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
test("isolated dependency cache", () => {
  expect(process.env.HOME).not.toBe(${JSON.stringify(f.home)});
  expect(process.env.REX_BLOCK).toBeUndefined();
  expect(process.env.XDG_CONFIG_HOME).toBe(join(process.env.HOME, ".config"));
  expect(process.env.BUN_INSTALL_CACHE_DIR).toBe(process.env.FIXTURE_EXPECTED_CACHE);
  expect(readFileSync(join(process.env.BUN_INSTALL_CACHE_DIR, "fixture-dependency"), "utf8")).toBe("cached");
  for (const name of ["mdbook", "mdbook-mermaid"]) {
    const run = Bun.spawnSync([name], { env: process.env });
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe("fixture-doc-tool");
  }
  expect(Bun.spawnSync(["rex"], { env: process.env }).exitCode).toBe(127);
});
`,
    );
    f.env.FIXTURE_EXPECTED_CACHE = cache;
    f.env.REX_BLOCK = "synthetic-host-block";
    f.setMock("process.exit(73);");
    const direct = [process.execPath, "test", "./tests/probe.test.ts"];
    const suite = [process.execPath, "scripts/test-all.ts", "./tests/probe.test.ts"];
    for (const argv of [direct, suite]) {
      const result = f.run(argv);
      expect(result.code, result.out + result.err).toBe(0);
      expect(result.out + result.err).toContain("1 pass");
    }
    const explicit = join(f.home, "other-cache");
    mkdirSync(explicit);
    writeFileSync(join(explicit, "fixture-dependency"), "cached");
    f.env.BUN_INSTALL_CACHE_DIR = explicit;
    f.env.FIXTURE_EXPECTED_CACHE = explicit;
    for (const argv of [direct, suite]) {
      const result = f.run(argv);
      expect(result.code, result.out + result.err).toBe(0);
      expect(result.out + result.err).toContain("1 pass");
    }
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
});
