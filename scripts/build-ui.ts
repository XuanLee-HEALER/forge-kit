import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { docsManifestName, inspectDocsOutput } from "./build-docs";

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
  const iconLicense = await Bun.file(join(ui, "src/icons-license.txt")).text();
  const [service, application, styles, index] = await Promise.all([
    Bun.build({
      entrypoints: [join(root, "src/ui/http/server.ts")],
      target: "bun",
      minify: true,
    }),
    Bun.build({
      entrypoints: [join(ui, "src/main.tsx")],
      tsconfig: join(ui, "tsconfig.json"),
      target: "browser",
      minify: true,
      banner: `/*! Lucide 1.91.0 icon licenses\n${iconLicense.trimEnd()}\n*/`,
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

  const assets = join(dist, "ui");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(assets, "index.html"), index);
  writeFileSync(join(assets, "app.css"), styles);
  await Promise.all([
    Bun.write(join(assets, "app.js"), application.outputs[0]),
    Bun.write(join(dist, "ui-server.js"), service.outputs[0]),
  ]);
}

/** Bundle local stylesheet imports into a single nonempty browser stylesheet. */
async function compileStyles(ui: string): Promise<string> {
  const build = await Bun.build({
    entrypoints: [join(ui, "src/styles.css")],
    target: "browser",
    minify: true,
    throw: false,
  });
  const [asset] = build.outputs;
  if (!build.success || build.outputs.length !== 1 || !asset.path.endsWith(".css"))
    throw new Error("UI CSS build failed: " + (build.logs.join("\n") || "Expected one CSS asset"));
  const output = await asset.text();
  if (!output.trim()) throw new Error("UI CSS build failed: Empty CSS asset");
  return output;
}
