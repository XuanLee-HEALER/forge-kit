/**
 * Opt-in live acceptance. Run from a clean candidate checkout after independent
 * architecture review. The caller supplies a private lease filename outside the
 * repository and an existing report directory. No raw service output is saved.
 *
 * bun tests/ui/live-read-model/run.ts setup "$lease" "$reports"
 * bun tests/ui/live-read-model/run.ts stage-registry "$lease" "$reports"
 * bun tests/ui/live-read-model/run.ts stage-readmodel "$lease" "$reports"
 * bun tests/ui/live-read-model/run.ts stage-compat "$lease" "$reports"
 * bun tests/ui/live-read-model/run.ts stage-perf "$lease" "$reports"
 * bun tests/ui/live-read-model/run.ts teardown "$lease" "$reports"
 */
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { sandbox } from "../../helpers/sandbox";
import { compatStage } from "./compat-stage";
import { Checks, fixture, type Lease, json, read } from "./harness";
import { perfStage } from "./perf-stage";
import { readmodelStage } from "./readmodel-stage";
import { registryStage } from "./registry-stage";

const [stage, leaseFile, reports] = process.argv.slice(2);
const repo = resolve(import.meta.dir, "../../..");
const command = "bun tests/ui/live-read-model/run.ts " + stage + " <lease> <reports>";
const output = (data: unknown) => json(join(reports, stage + ".json"), data);
const checksum = (path: string) => new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");
const git = (...args: string[]) => Bun.spawnSync(["git", "-C", repo, ...args]);

function load(): Lease {
  const lease = read<Lease>(leaseFile);
  const real = realpathSync(lease.root);
  if (
    dirname(real) !== realpathSync(tmpdir()) ||
    !basename(real).startsWith("forge-v05-") ||
    readFileSync(join(real, "live-owner"), "utf8") !== lease.token
  )
    throw new Error("lease ownership check failed");
  return lease;
}

async function setup() {
  if (existsSync(leaseFile)) throw new Error("lease already exists");
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain", "--untracked-files=normal");
  if (head.exitCode || status.exitCode || status.stdout.toString().trim())
    throw new Error("candidate checkout must be clean");
  const sha = head.stdout.toString().trim();
  const codes: Record<string, number | null> = {};
  for (const phase of ["check", "build"]) {
    const result = Bun.spawnSync(["just", phase], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 300_000,
    });
    codes[phase] = result.exitCode;
    if (result.exitCode !== 0) {
      output({ command, sha, codes, status: "failed", incomplete: ["E01/E02"] });
      throw new Error("candidate check/build failed");
    }
  }
  const s = sandbox();
  const lease: Lease = { root: realpathSync(s.root), token: randomUUID(), sha, env: s.env };
  writeFileSync(join(lease.root, "live-owner"), lease.token, { mode: 0o600 });
  writeFileSync(leaseFile, JSON.stringify(lease), { mode: 0o600, flag: "wx" });
  const dist = join(lease.root, "dist");
  mkdirSync(dist);
  cpSync(join(repo, "dist/ui-server.js"), join(dist, "ui-server.js"));
  cpSync(join(repo, "dist/ui"), join(dist, "ui"), { recursive: true });
  const release = join(lease.root, "release");
  mkdirSync(join(release, "dist"), { recursive: true });
  for (const entry of ["kit.toml", "core", "templates", "global-skills"])
    cpSync(join(repo, entry), join(release, entry), { recursive: true });
  for (const entry of ["cli.js", "ui-server.js"])
    cpSync(join(repo, "dist", entry), join(release, "dist", entry));
  lease.env.FORGE_KIT_ROOT = release;
  writeFileSync(leaseFile, JSON.stringify(lease), { mode: 0o600 });
  output({
    command,
    sha,
    codes,
    status: "pass",
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    dependencies: checksum(join(repo, "bun.lock")),
    artifact: checksum(join(dist, "ui-server.js")),
    static: ["index.html", "app.js", "app.css"].map((name) => [name, checksum(join(dist, "ui", name))]),
  });
}

async function main() {
  if (!stage || !leaseFile || !reports)
    throw new Error("stage, private lease filename, and report directory required");
  if (stage === "setup") return setup();
  if (stage === "teardown" && !existsSync(leaseFile)) {
    output({ command, status: "pass", alreadyRemoved: true });
    return;
  }
  const lease = load();
  if (stage === "teardown") {
    // Normal stage finalizers own the process group and check port release.
    // Never signal a PID read from a stale lease; fail closed if a group exit
    // receipt is missing, keeping the private lease available for diagnosis.
    for (const dir of readdirSync(lease.root)) {
      if (!dir.startsWith("stage-")) continue;
      const processFile = join(lease.root, dir, "process.json");
      if (existsSync(processFile) && !existsSync(join(lease.root, dir, "process-exit.json")))
        throw new Error("unconfirmed fixture process exit");
    }
    rmSync(lease.root, { recursive: true });
    rmSync(leaseFile);
    output({ command, sha: lease.sha, status: "pass", removed: true });
    return;
  }
  const f = fixture(lease, stage);
  const checks: Checks = new Checks();
  const start = performance.now();
  try {
    switch (stage) {
      case "stage-registry":
        await registryStage(lease, f, checks);
        break;
      case "stage-readmodel":
        await readmodelStage(f, checks);
        break;
      case "stage-compat":
        await compatStage(f, checks);
        break;
      case "stage-perf":
        await perfStage(f, checks);
        break;
      default:
        throw new Error("unknown stage");
    }
  } catch {
    if (!checks.failed.length) checks.failed.push("stage interrupted or bounded assertion failed");
  } finally {
    try {
      await f.stop();
    } catch {
      checks.failed.push("service or process-group cleanup failed");
    }
    output({
      command,
      sha: lease.sha,
      artifact: checksum(join(lease.root, "dist/ui-server.js")),
      status: checks.failed.length ? "failed" : checks.incomplete.length ? "incomplete" : "pass",
      exitCode: checks.failed.length ? 1 : checks.incomplete.length ? 2 : 0,
      durationMs: performance.now() - start,
      ...checks,
    });
  }
  process.exitCode = checks.failed.length ? 1 : checks.incomplete.length ? 2 : 0;
}
await main().catch(() => {
  console.error("Live acceptance command failed. Check the stage receipt and retained private lease.");
  process.exitCode = 1;
});
