import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { type ArtifactProbe, probeArtifact, takeProbe } from "./session-fixture-probe";

const [root, registryPath, staticRoot, artifactProbeOption] = process.argv.slice(2);
const inFixture = (path: string) => {
  const child = relative(root, path);
  return child !== "" && child !== ".." && !child.startsWith("../") && !isAbsolute(child);
};
if (
  !root ||
  homedir() !== process.env.HOME ||
  !inFixture(homedir()) ||
  !inFixture(registryPath) ||
  !inFixture(staticRoot) ||
  [process.env.CODEX_HOME, process.env.FORGE_CODEX_SESSIONS_DIR].some((path) => path && !inFixture(path))
) {
  throw new Error("Session HTTP worker requires isolated paths");
}
const artifact = artifactProbeOption ? (JSON.parse(artifactProbeOption) as ArtifactProbe) : undefined;
if (artifact) {
  if (
    ![
      artifact.path,
      ...(artifact.swap ? Object.values(artifact.swap) : []),
      ...(artifact.directRead ? [artifact.directRead.root] : []),
    ].every(inFixture)
  )
    throw new Error("Artifact probe requires isolated paths");
  probeArtifact(artifact);
}
process.env.FORGE_FIXTURE_PROBE_ROOT = root;
if (artifact) process.env.FORGE_FIXTURE_ARTIFACT = JSON.stringify(artifact);
await import("./session-fixture-preload");
const spawn = Bun.spawn;
Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
  const [command, options] = args;
  if (Array.isArray(command) && command[1]?.endsWith("/src/ui/http/server.ts")) {
    return Reflect.apply(spawn, Bun, [
      [command[0], "--preload", join(import.meta.dir, "session-fixture-preload.ts"), ...command.slice(1)],
      { ...options, env: { ...process.env, FORGE_FIXTURE_WORKER: "1" } },
    ]);
  }
  return Reflect.apply(spawn, Bun, args);
}) as typeof Bun.spawn;

function combinedProbe() {
  const current = takeProbe();
  const log = join(root, "worker-probes.jsonl");
  if (!existsSync(log)) return current;
  // Only consume complete lines, including those recorded by background jobs.
  const text = readFileSync(log, "utf8");
  const records = text
    .slice(0, text.lastIndexOf("\n") + 1)
    .split("\n")
    .filter(Boolean);
  for (const line of records.slice(workerRecords)) {
    const worker = JSON.parse(line) as ReturnType<typeof takeProbe>;
    current.reads.push(...worker.reads);
    current.entries.push(...worker.entries);
    current.largestBuffer = Math.max(current.largestBuffer, worker.largestBuffer);
    current.watchPaths.push(...worker.watchPaths);
    current.activeTimers += worker.activeTimers;
    current.scheduledTimers += worker.scheduledTimers;
  }
  workerRecords = records.length;
  return current;
}
let workerRecords = 0;
const { startUiServer } = await import("../../src/ui/http/server");
const server = startUiServer({ host: "127.0.0.1", port: 0, registryPath, staticRoot });
process.on("message", async (message) => {
  if (message === "probeArtifactReader" && artifact?.directRead) {
    const { readArtifactMedia } = await import("../../src/ui/http/artifacts");
    const { UiError } = await import("../../src/ui/http/http-error");
    const { root, taskId, scope, name } = artifact.directRead;
    let directArtifactError: { status: number; code: string } | undefined;
    try {
      readArtifactMedia(root, taskId, scope, name);
    } catch (error) {
      if (!(error instanceof UiError)) throw error;
      directArtifactError = { status: error.status, code: error.code };
    }
    process.send?.({ ...combinedProbe(), directArtifactError });
    return;
  }
  if (message === "probe") {
    process.send?.(combinedProbe());
    return;
  }
  if (message !== "stop") return;
  await server.stop(true);
  process.exit(0);
});
process.send?.(server.port);
