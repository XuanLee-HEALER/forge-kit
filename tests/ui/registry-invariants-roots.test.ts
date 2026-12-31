import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adminFixture } from "./admin-fixture";

test("R01 actual init/sync skip both temporary aliases and register a segment-prefix sibling", () => {
  const f = adminFixture();
  const external: string[] = [];
  try {
    const { FORGE_UI_REGISTRY: _registry, ...env }: NodeJS.ProcessEnv = f.env;
    const customTmp = join(f.work, "temporary");
    mkdirSync(customTmp);
    env.TMPDIR = customTmp;
    const prefixSibling = join(f.work, "temporary-sibling");
    mkdirSync(prefixSibling);
    const registry = join(f.xdg, "forge-kit/ui-registry.json");
    const ordinary = join(f.work, "ordinary");
    mkdirSync(ordinary);
    const temporaryAlias = join(customTmp, "ordinary-alias");
    symlinkSync(ordinary, temporaryAlias);
    const temporaryTarget = join(customTmp, "target");
    mkdirSync(temporaryTarget);
    const ordinaryAlias = join(f.work, "temporary-alias");
    symlinkSync(temporaryTarget, ordinaryAlias);

    const roots = [temporaryAlias, ordinaryAlias, customTmp];
    for (const base of ["/tmp", "/private/tmp", tmpdir(), realpathSync(tmpdir())]) {
      // Both Darwin spellings are exercised through the public CLI.
      const root = mkdtempSync(join(base, "forge-registry-invariants-"));
      external.push(root);
      roots.push(root);
    }
    for (const root of roots) {
      for (const action of ["init", "sync"]) {
        f.ok([action, root], { env });
        expect(existsSync(join(f.xdg, "forge-kit")), action).toBe(false);
      }
    }

    f.ok(["init", prefixSibling], { env });
    f.ok(["sync", prefixSibling], { env });
    expect(f.read(registry).instances.map(({ root }) => root)).toEqual([realpathSync(prefixSibling)]);
    const before = readFileSync(registry);
    for (const root of roots) {
      for (const action of ["init", "sync"]) {
        f.ok([action, root], { env });
        expect(readFileSync(registry), action).toEqual(before);
      }
    }
  } finally {
    for (const root of external) rmSync(root, { recursive: true, force: true });
    f.cleanup();
  }
}, 90_000);

test("R01 classification probe covers sharded T components and similar system prefixes", () => {
  const f = adminFixture();
  try {
    const { FORGE_UI_REGISTRY: _registry, ...env }: NodeJS.ProcessEnv = f.env;
    f.ok(["init", f.work], { env });
    const registry = join(f.xdg, "forge-kit/ui-registry.json");
    const probe = join(f.root, "classify-root.ts");
    const module = join(import.meta.dir, "../../src/instance-registry/auto-register.ts");
    writeFileSync(
      probe,
      `import { autoRegisterWorkbench } from ${JSON.stringify(module)};
autoRegisterWorkbench(process.argv[2], true, process.argv[3]);`,
    );
    const before = readFileSync(registry);
    // Synthetic original paths supplement actual CLI evidence for system directories
    // where the current account cannot create arbitrary additional shard levels.
    for (const base of ["/var/folders", "/private/var/folders"]) {
      for (const tail of ["a/b/T/fixture", "a/b/c/d/T/fixture"]) {
        f.ok([f.work, join(base, tail)], { env, entry: probe });
        expect(readFileSync(registry)).toEqual(before);
      }
    }
    for (const original of [
      "/tmp-similar/fixture",
      "/private/tmp-similar/fixture",
      "/var/folders-similar/a/T/fixture",
      "/private/var/folders/a/b/T-similar/fixture",
    ]) {
      rmSync(registry);
      f.ok([f.work, original], { env, entry: probe });
      expect(f.read(registry).instances.map(({ root }) => root)).toEqual([realpathSync(f.work)]);
    }
  } finally {
    f.cleanup();
  }
}, 20_000);
