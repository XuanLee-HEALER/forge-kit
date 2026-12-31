import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const fixture = process.env.FORGE_FIXTURE_REFRESH_DIR!;
const selected = process.env.FORGE_FIXTURE_REFRESH_REPO!;
const original = Bun.spawnSync;
Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
  const [argv] = args;
  if (Array.isArray(argv) && argv[0] === "git" && argv[2] === selected && existsSync(join(fixture, "hold"))) {
    appendFileSync(join(fixture, "blocked.jsonl"), JSON.stringify({ pid: process.pid, argv }) + "\n");
    const deadline = performance.now() + 15000;
    while (existsSync(join(fixture, "hold"))) {
      if (performance.now() >= deadline) throw new Error("Fixture barrier expired");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    if (existsSync(join(fixture, "fail"))) process.exit(93);
  }
  return Reflect.apply(original, Bun, args);
}) as typeof original;
