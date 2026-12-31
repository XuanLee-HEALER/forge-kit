import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { LedgerProbe } from "../../src/ui/projections/ledger-probe";

const fixture = process.env.FORGE_PROBE_LIFETIME_ROOT!;
const repo = process.env.FORGE_PROBE_LIFETIME_REPO!;
const sample = LedgerProbe.prototype.sample;
LedgerProbe.prototype.sample = function (...args: Parameters<typeof sample>) {
  const value = Reflect.apply(sample, this, args);
  appendFileSync(join(fixture, "probe-samples"), JSON.stringify([args[0], process.pid]) + "\n");
  return value;
};

const spawn = Bun.spawnSync;
Bun.spawnSync = ((...args: Parameters<typeof spawn>) => {
  const [argv] = args;
  const hold = join(fixture, "git-hold");
  if (Array.isArray(argv) && argv[0] === "git" && argv[2] === repo && existsSync(hold)) {
    appendFileSync(join(fixture, "git-entered"), "entered\n");
    const deadline = performance.now() + 7000;
    while (existsSync(hold)) {
      if (performance.now() >= deadline) throw new Error("Fixture Git barrier expired");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  return Reflect.apply(spawn, Bun, args);
}) as typeof spawn;
