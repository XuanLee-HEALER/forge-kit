import { expect } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executorFixture } from "./executor";

export function verificationLocaleFixture() {
  const f = executorFixture("0.5");

  function scope(id: string) {
    const dir = join(f.root, ".workbench/specs", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "scope.md"), "Check observable results.\n");
    return dir;
  }

  function cli(bin: string, args: string[], env?: Record<string, string>) {
    const result = f.cli(bin, args, env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  }

  return { f, scope, cli };
}
