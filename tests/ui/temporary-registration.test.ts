import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { adminFixture } from "./admin-fixture";

test("R01 default temporary-root init and sync do not create or update registration", () => {
  const f = adminFixture({ temporaryWork: true });
  try {
    const { FORGE_UI_REGISTRY: _registry, ...env } = f.env;
    const registry = join(f.xdg, "forge-kit/ui-registry.json");
    for (const action of ["init", "sync"]) {
      f.ok([action, f.work], { env });
      expect(existsSync(join(f.xdg, "forge-kit"))).toBe(false);
    }
    f.ok(["ui", "register"], { env });
    const before = readFileSync(registry);
    for (const action of ["init", "sync"]) {
      f.ok([action, f.work], { env });
      expect(readFileSync(registry)).toEqual(before);
    }
  } finally {
    f.cleanup();
  }
}, 20_000);
