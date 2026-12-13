import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { takeProbe } from "./session-fixture-probe";

const [root, registryPath, staticRoot] = process.argv.slice(2);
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
// Bun's built-in ESM bindings are immutable. Route FS imports in the UI reader through
// an equivalent test-only loader, with the native FS operations retained behind the probe.
const probe = JSON.stringify(join(import.meta.dir, "session-fixture-probe.ts"));
Bun.plugin({
  name: "Fixture Codex I/O probe",
  setup(build) {
    build.onLoad({ filter: /\/src\/(?:ui|audit|shared)\/.*\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents:
        readFileSync(path, "utf8").replaceAll('"node:fs"', probe) +
        (path.includes("/src/ui/sessions/")
          ? `
import { probeBuffer as Buffer } from ${probe};
`
          : "") +
        (path.endsWith("/src/ui/sessions/observer.ts")
          ? `
import { observerSetTimeout as setTimeout, observerClearTimeout as clearTimeout } from ${probe};
`
          : ""),
    }));
  },
});
const { startUiServer } = await import("../../src/ui/server");
const server = startUiServer({ host: "127.0.0.1", port: 0, registryPath, staticRoot });
process.on("message", async (message) => {
  if (message === "probe") {
    process.send?.(takeProbe());
    return;
  }
  if (message !== "stop") return;
  await server.stop(true);
  process.exit(0);
});
process.send?.(server.port);
