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
 * bun tests/ui/live-read-model/run.ts stage-telemetry-1440-light "$lease" "$reports"
 * (repeat for 1440-dark, 1024-light, 1024-dark, stage-telemetry-events, and stage-telemetry-recovery)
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
import type { Lease } from "./harness";
import { recoverStage } from "./recovery";
const json = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8"));

const [stage, leaseFile, reports] = process.argv.slice(2);
const repo = resolve(import.meta.dir, "../../..");
const command = "bun tests/ui/live-read-model/run.ts " + stage + " <lease> <reports>";
const receiptId = randomUUID();
const receiptContext: Record<string, unknown> = { receiptId };
const counterPath = () => join(reports, "scaffold-exceptions.json");
const exceptionCount = () => (existsSync(counterPath()) ? read<number>(counterPath()) : 0);
const output = (data: { status: string; exitCode: number; [key: string]: unknown }) => {
  const consecutiveExceptions =
    data.status === "exception"
      ? exceptionCount() + 1
      : data.status === "stopped" || stage === "teardown"
        ? exceptionCount()
        : 0;
  const receipt = { command, ...receiptContext, ...data, consecutiveExceptions };
  json(join(reports, stage + "-" + receiptId + ".json"), receipt);
  json(join(reports, stage + ".json"), receipt);
  json(counterPath(), consecutiveExceptions);
  process.exitCode = data.exitCode;
};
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

const artifactNames = [
  "dist/ui-server.js",
  "dist/ui/index.html",
  "dist/ui/app.js",
  "dist/ui/app.css",
  "release/dist/cli.js",
];
function candidate(sha: string) {
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain", "--untracked-files=normal");
  if (
    head.exitCode ||
    status.exitCode ||
    head.stdout.toString().trim() !== sha ||
    status.stdout.toString().trim()
  )
    throw new Error("candidate drift");
}
function verifyArtifacts(lease: Lease) {
  candidate(lease.sha);
  if (
    !lease.artifacts ||
    artifactNames.some((name) => checksum(join(lease.root, name)) !== lease.artifacts?.[name])
  )
    throw new Error("artifact drift");
}
async function setup() {
  if (existsSync(leaseFile)) throw new Error("lease already exists");
  const head = git("rev-parse", "HEAD");
  const status = git("status", "--porcelain", "--untracked-files=normal");
  if (head.exitCode || status.exitCode || status.stdout.toString().trim())
    throw new Error("candidate checkout must be clean");
  const sha = head.stdout.toString().trim();
  const codes: Record<string, number | null> = {};
  Object.assign(receiptContext, { sha, codes });
  for (const phase of ["check", "build", "docs-build"]) {
    const result = Bun.spawnSync(["just", phase], {
      cwd: repo,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 300_000,
    });
    codes[phase] = result.exitCode;
    if (result.signalCode || result.exitCode === null) throw new Error("candidate command interrupted");
    if (result.exitCode !== 0) {
      output({ command, sha, codes, status: "failed", exitCode: 1, incomplete: ["E01/E02"] });
      return;
    }
  }
  const staticFiles = readdirSync(join(repo, "dist/ui")).sort();
  receiptContext.staticFiles = staticFiles;
  if (staticFiles.join(",") !== "app.css,app.js,index.html") {
    output({ status: "failed", exitCode: 1, incomplete: ["T01 static file set"] });
    return;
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
  candidate(sha);
  lease.artifacts = Object.fromEntries(artifactNames.map((name) => [name, checksum(join(lease.root, name))]));
  writeFileSync(leaseFile, JSON.stringify(lease), { mode: 0o600 });
  const probe = await (await import("./probe")).candidateProbe(lease);
  verifyArtifacts(lease);
  output({
    command,
    sha,
    codes,
    probe,
    status: "pass",
    exitCode: 0,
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
  if (stage !== "teardown" && exceptionCount() >= 3) {
    output({
      command,
      status: "stopped",
      exitCode: 3,
      unexecuted: [stage],
      reason: "three consecutive scaffold exceptions",
    });
    return;
  }
  if (stage === "setup") return await setup();
  if (stage === "teardown" && !existsSync(leaseFile)) {
    output({ command, status: "pass", exitCode: 0, alreadyRemoved: true });
    return;
  }
  const lease = load();
  Object.assign(receiptContext, { sha: lease.sha, artifact: lease.artifacts?.["dist/ui-server.js"] });
  if (stage === "teardown") {
    for (const dir of readdirSync(lease.root)) {
      if (dir.startsWith("stage-")) await recoverStage(lease.root, join(lease.root, dir));
    }
    rmSync(lease.root, { recursive: true });
    rmSync(leaseFile);
    output({ command, sha: lease.sha, status: "pass", exitCode: 0, removed: true });
    return;
  }
  const supplements: Record<string, string[]> = {
    "stage-registry": [
      "tests/ui/registry-invariants-roots.test.ts",
      "tests/ui/registry-invariants-races.test.ts",
      "tests/ui/read-model-registry.test.ts",
    ],
    "stage-readmodel": [
      "tests/ui/read-model-http.test.ts",
      "tests/ui/read-model-refresh.test.ts",
      "tests/ui/read-model-wal.test.ts",
      "tests/ui/verification-diagnostics.test.ts",
    ],
    "stage-compat": [
      "tests/ui/read-model-sse.test.ts",
      "tests/ui/read-model-audit-boundary.test.ts",
      "tests/ui/http-boundaries.test.ts",
      "tests/ui/artifact-media.test.ts",
      "tests/ui/session-http.test.ts",
      "tests/ui/cost-http.test.ts",
      "tests/ui/changes.test.ts",
      "tests/ui/history-http.test.ts",
    ],
    "stage-perf": ["tests/ui/read-model-refresh.test.ts"],
    "stage-telemetry-events": [
      "tests/ui/browser-snapshots.test.ts",
      "tests/ui/browser-family.test.ts",
      "tests/ui/sse-updates.test.ts",
    ],
    "stage-telemetry-recovery": [
      "tests/ui/browser-snapshots.test.ts",
      "tests/ui/browser-jump-isolation.test.ts",
      "tests/ui/browser-changes-cost.test.ts",
      "tests/ui/http-ledger.test.ts",
      "tests/ui/archive-privacy.test.ts",
      "tests/ui/http-boundaries.test.ts",
    ],
  };
  const matrix = /^stage-telemetry-(1440|1024)-(light|dark)$/.exec(stage);
  const stages = Object.keys(supplements);
  if (matrix) stages.push(stage);
  if (!stages.includes(stage)) throw new Error("unknown stage");
  const { Checks, fixture, AssertionFailure } = await import("./harness");
  const checks = new Checks();
  const start = performance.now();
  let f: ReturnType<typeof fixture> | undefined;
  let completed = false;
  try {
    verifyArtifacts(lease);
    f = fixture(lease, stage);
    if (matrix)
      await (await import("./telemetry-stage")).telemetryStage(
        f,
        checks,
        reports,
        Number(matrix[1]),
        matrix[2] as "light" | "dark",
        receiptId,
      );
    switch (stage) {
      case "stage-telemetry-recovery":
        await (await import("./telemetry-recovery")).telemetryRecovery(f, checks);
        break;
      case "stage-telemetry-events":
        await (await import("./telemetry-events")).telemetryEvents(f, checks);
        break;
      case "stage-registry":
        await (await import("./registry-stage")).registryStage(lease, f, checks);
        break;
      case "stage-readmodel":
        await (await import("./readmodel-stage")).readmodelStage(f, checks);
        break;
      case "stage-compat":
        await (await import("./compat-stage")).compatStage(f, checks);
        break;
      case "stage-perf":
        await (await import("./perf-stage")).perfStage(f, checks);
        break;
    }
    completed = true;
  } catch (error) {
    if (!(error instanceof AssertionFailure))
      checks.exceptions.push(
        error instanceof Error && /timeout/i.test(error.name + error.message)
          ? "stage bounded timeout"
          : "stage execution or candidate drift",
      );
  } finally {
    try {
      await f?.stop();
      if (f && existsSync(join(f.root, "process-exit.json")))
        checks.observations.serviceExit = read(join(f.root, "process-exit.json"));
    } catch {
      checks.exceptions.push("service or process-group cleanup");
    }
    try {
      verifyArtifacts(lease);
    } catch {
      checks.exceptions.push("candidate or artifact drift");
    }
    const exitCode = checks.exceptions.length
      ? 3
      : checks.failed.length
        ? 1
        : checks.incomplete.length
          ? 2
          : 0;
    output({
      command,
      sha: lease.sha,
      artifact: lease.artifacts?.["dist/ui-server.js"],
      status:
        exitCode === 3 ? "exception" : exitCode === 1 ? "failed" : exitCode === 2 ? "incomplete" : "pass",
      exitCode,
      durationMs: performance.now() - start,
      unexecuted: completed ? [] : ["remaining assertions in " + stage],
      assertionCount: checks.passed.length + checks.failed.length,
      independentEvidencePaths: supplements[stage] ?? [],
      ...checks,
    });
  }
}
await main().catch(() => {
  if (stage && reports) {
    output({
      command,
      status: "exception",
      exitCode: 3,
      unexecuted: [stage === "setup" ? "remaining candidate setup or probe" : stage],
      reason: "scaffold execution failed",
    });
  }
  console.error("Live acceptance command failed. Check the stage receipt and retained private lease.");
  process.exitCode = 3;
});
