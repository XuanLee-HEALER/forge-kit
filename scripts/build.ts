import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildVerificationScripts,
  embeddedVerificationPlugin,
} from "../src/verification-runtime/execution/embedded-script-build";

import { checkInstallSkill } from "./generate-install-skill";
import { buildDocs } from "./build-docs";
import { embeddedShellParser } from "./build-shell-parser";
import { buildUi, inspectBuildOutput } from "./build-ui";

const root = join(import.meta.dir, "..");
const dist = process.argv[2] ? resolve(process.argv[2]) : join(root, "dist");
const cliOnly = process.argv[3] === "--cli-only";
const manifest = Bun.TOML.parse(readFileSync(join(root, "kit.toml"), "utf8")) as {
  managed: { bin_bundles: string[] };
};
if (manifest.managed.bin_bundles.join(",") !== "cli.js")
  throw new Error("Expected a single managed CLI bundle");
await checkInstallSkill();
const oldJavaScript = inspectBuildOutput(dist, cliOnly);
mkdirSync(dist, { recursive: true });

const { verificationSupervisorSource, failureParserSource } = await buildVerificationScripts();
const verificationScripts = embeddedVerificationPlugin({ verificationSupervisorSource, failureParserSource });
const parser = embeddedShellParser();
const result = await Bun.build({
  entrypoints: [join(root, "src/bin/cli.ts")],
  target: "bun",
  minify: true,
  outdir: dist,
  naming: "cli.js",
  plugins: [verificationScripts.plugin, parser.plugin],
});
if (!result.success) throw new Error("Expected a CLI with one embedded shell parser");
parser.checkLoaded("a CLI");
verificationScripts.checkLoaded();
if (!cliOnly) {
  await buildUi(root, dist);
  await buildDocs(root, dist);
}
for (const path of oldJavaScript) unlinkSync(path);
