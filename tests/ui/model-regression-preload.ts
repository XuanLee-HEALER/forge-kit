import fs from "node:fs";
import { join } from "node:path";

const fixture = process.env.FORGE_MODEL_REGRESSION_ROOT!;
const repo = process.env.FORGE_MODEL_REGRESSION_REPO!;
function barrier(kind: string) {
  const hold = join(fixture, kind + "-hold");
  if (!fs.existsSync(hold)) return;
  fs.appendFileSync(join(fixture, kind + "-entered"), "entered\n");
  const deadline = performance.now() + 15000;
  while (fs.existsSync(hold)) {
    if (performance.now() >= deadline) throw new Error("Fixture barrier expired");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
  if (fs.existsSync(join(fixture, kind + "-fail"))) process.exit(93);
}

const spawn = Bun.spawnSync;
Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
  const [argv] = args;
  if (Array.isArray(argv) && argv[0] === "git" && argv[2] === repo) barrier("git");
  return Reflect.apply(spawn, Bun, args);
}) as typeof spawn;

const parseToml = Bun.TOML.parse;
Bun.TOML.parse = ((input: string) => {
  if (input.includes("model-regression-trust-marker")) barrier("runs");
  return parseToml(input);
}) as typeof parseToml;
