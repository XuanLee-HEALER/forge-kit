import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type ArtifactProbe, probeArtifact, takeProbe } from "./session-fixture-probe";

const root = process.env.FORGE_FIXTURE_PROBE_ROOT!;
const artifact = process.env.FORGE_FIXTURE_ARTIFACT
  ? (JSON.parse(process.env.FORGE_FIXTURE_ARTIFACT) as ArtifactProbe)
  : undefined;
if (artifact) probeArtifact(artifact);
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

// Persist completed worker observations before returning the real IPC reply.
if (process.env.FORGE_FIXTURE_WORKER === "1") {
  const send = process.send!.bind(process);
  process.send = ((...args: Parameters<NonNullable<typeof process.send>>) => {
    appendFileSync(join(root, "worker-probes.jsonl"), JSON.stringify(takeProbe()) + "\n");
    return Reflect.apply(send, process, args);
  }) as typeof process.send;
}
