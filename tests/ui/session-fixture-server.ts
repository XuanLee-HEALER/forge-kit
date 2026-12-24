import { appendFileSync, existsSync, readFileSync } from "node:fs";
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
// Bun's built-in ESM bindings are immutable. Route FS imports in the UI reader through
// an equivalent test-only loader, with the native FS operations retained behind the probe.
const probe = JSON.stringify(join(import.meta.dir, "session-fixture-probe.ts"));
Bun.plugin({
  name: "Fixture Codex I/O probe",
  setup(build) {
    build.onLoad(
      { filter: /\/src\/(?:ui|audit|shared|ledger\/(?:archive|cost|rollout)|rollout)\/.*\.ts$/ },
      ({ path }) => ({
        loader: "ts",
        contents:
          readFileSync(path, "utf8").replaceAll('"node:fs"', probe) +
          (path.includes("/src/ui/sessions/") ||
          (artifact && /\/src\/ui\/http\/artifact(?:s|-image)\.ts$/.test(path))
            ? `
import { probeBuffer as Buffer } from ${probe};
`
            : "") +
          (path.endsWith("/src/ui/sessions/observer.ts")
            ? `
import { observerSetTimeout as setTimeout, observerClearTimeout as clearTimeout } from ${probe};
`
            : ""),
      }),
    );
  },
});
if (process.env.FORGE_FIXTURE_MARKDOWN_PROBE === "1") {
  const react = Bun.markdown.react;
  Bun.markdown.react = (text, ...args) => {
    appendFileSync(join(root, "markdown-parser-inputs.jsonl"), JSON.stringify(text) + "\n");
    if (
      typeof text === "string" &&
      text.includes("FIXTURE_PARSER_FAILURE") &&
      existsSync(join(root, "fail-markdown-parser"))
    ) {
      throw new Error("Synthetic Markdown parser failure");
    }
    return react(text, ...args);
  };
}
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
    process.send?.({ ...takeProbe(), directArtifactError });
    return;
  }
  if (message === "probe") {
    process.send?.(takeProbe());
    return;
  }
  if (message !== "stop") return;
  await server.stop(true);
  process.exit(0);
});
process.send?.(server.port);
