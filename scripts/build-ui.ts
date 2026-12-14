import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { docsManifestName, inspectDocsOutput } from "./build-docs";
import { embeddedShellParser } from "./build-shell-parser";

const uiFiles = ["index.html", "app.js", "app.css"];

/** Refuse unknown files and symlinks before a rebuild can overwrite any of them. */
export function inspectBuildOutput(dist: string, cliOnly: boolean): string[] {
  const status = lstatSync(dist, { throwIfNoEntry: false });
  if (!status) return [];
  if (!status.isDirectory()) throw new Error("Unexpected build output. Inspect before rebuilding: " + dist);
  if (!cliOnly) inspectDocsOutput(dist);
  const oldJavaScript: string[] = [];
  for (const entry of readdirSync(dist, { withFileTypes: true })) {
    const path = join(dist, entry.name);
    if (!cliOnly && (entry.name === "docs" || entry.name === docsManifestName)) continue;
    if (!cliOnly && entry.name === "ui" && entry.isDirectory()) {
      for (const asset of readdirSync(path, { withFileTypes: true })) {
        if (!asset.isFile() || !uiFiles.includes(asset.name))
          throw new Error("Unexpected build output. Inspect before rebuilding: " + join(path, asset.name));
      }
    } else if (entry.isFile() && entry.name.endsWith(".js")) {
      if (entry.name !== "cli.js" && (cliOnly || entry.name !== "ui-server.js")) oldJavaScript.push(path);
    } else {
      throw new Error("Unexpected build output. Inspect before rebuilding: " + path);
    }
  }
  return oldJavaScript;
}

/** Build service and browser separately so neither becomes a CLI runtime dependency. */
export async function buildUi(root: string, dist: string): Promise<void> {
  const ui = join(root, "ui");
  const parser = embeddedShellParser();
  const [service, application, styles, index] = await Promise.all([
    Bun.build({
      entrypoints: [join(root, "src/ui/http/server.ts")],
      target: "bun",
      minify: true,
      plugins: [parser.plugin],
    }),
    Bun.build({
      entrypoints: [join(ui, "src/main.tsx")],
      tsconfig: join(ui, "tsconfig.json"),
      target: "browser",
      minify: true,
    }),
    compileStyles(ui),
    Bun.file(join(ui, "index.html")).text(),
  ]);
  if (
    !service.success ||
    service.outputs.length !== 1 ||
    !application.success ||
    application.outputs.length !== 1
  )
    throw new Error("Expected separate JavaScript bundles for the UI service and application");

  parser.checkLoaded("a UI service");
  const assets = join(dist, "ui");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, "index.html"), index);
  writeFileSync(join(assets, "app.css"), styles);
  await Promise.all([
    Bun.write(join(assets, "app.js"), application.outputs[0]),
    Bun.write(join(dist, "ui-server.js"), service.outputs[0]),
  ]);
}

/** Invoke the locked Tailwind CLI with Bun even in environments without Node. */
async function compileStyles(ui: string): Promise<string> {
  const manifestPath = Bun.fileURLToPath(import.meta.resolve("@tailwindcss/cli/package.json"));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { bin: { tailwindcss: string } };
  const program = join(dirname(manifestPath), manifest.bin.tailwindcss);
  const child = Bun.spawn([process.execPath, program, "--input", "src/styles.css", "--minify"], {
    cwd: ui,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [output, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0 || !output.trim()) throw new Error("UI CSS build failed: " + error.trim());
  return output;
}
