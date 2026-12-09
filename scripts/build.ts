import { mkdirSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { buildVerificationScripts, embeddedVerificationPlugin } from "../src/verify/embedded-script-build";

const root = join(import.meta.dir, "..");
const dist = process.argv[2] ? resolve(process.argv[2]) : join(root, "dist");
const manifest = Bun.TOML.parse(readFileSync(join(root, "kit.toml"), "utf8")) as {
  managed: { bin_bundles: string[] };
};
if (manifest.managed.bin_bundles.join(",") !== "cli.js")
  throw new Error("Expected a single managed CLI bundle");
mkdirSync(dist, { recursive: true });
const entries = readdirSync(dist, { withFileTypes: true });
for (const entry of entries) {
  if (!entry.isFile() || !entry.name.endsWith(".js"))
    throw new Error("Unexpected build output. Inspect before rebuilding: " + join(dist, entry.name));
}

const parserEntry = import.meta.resolve("sh-syntax/sync");
const { verificationSupervisorSource, failureParserSource } = await buildVerificationScripts();
const verificationScripts = embeddedVerificationPlugin({ verificationSupervisorSource, failureParserSource });
let parserLoads = 0;
const result = await Bun.build({
  entrypoints: [join(root, "src/bin/cli.ts")],
  target: "bun",
  minify: true,
  outdir: dist,
  naming: "cli.js",
  plugins: [
    verificationScripts.plugin,
    {
      name: "embedded-shell-parser",
      setup(builder) {
        builder.onLoad({ filter: /[/\\]sh-syntax[/\\]lib[/\\]sync[/\\]index\.js$/ }, ({ path }) => {
          if (Bun.pathToFileURL(path).href !== parserEntry || ++parserLoads !== 1)
            throw new Error("Unexpected sh-syntax/sync entry");
          const packageRoot = join(dirname(path), "../..");
          const source = readFileSync(path, "utf8");
          const initialization = "getProcessor(readFileSync(path.resolve(moduleDir, '../../main.wasm')))";
          const metadata = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
          if (metadata.version !== "0.8.7" || source.split(initialization).length !== 2)
            throw new Error("The locked sh-syntax/sync runtime initialization has changed");
          const notices = readFileSync(join(import.meta.dir, "wasm-licenses.txt"), "utf8");
          const license = readFileSync(join(packageRoot, "LICENSE"), "utf8") + "\n" + notices;
          const wasm = Buffer.from(Bun.gzipSync(readFileSync(join(packageRoot, "main.wasm")))).toString(
            "base64",
          );
          // The upstream Node entry computes __dirname even after replacing the
          // file load. Bun otherwise serializes the build machine's absolute path.
          const directories = source.indexOf("const importMetaUrl =");
          const processor = source.indexOf("export const processor =");
          if (
            directories < 0 ||
            processor < directories ||
            !source.slice(directories, processor).includes("__dirname")
          )
            throw new Error("The locked sh-syntax asset lookup has changed");
          const portableEntry = source.slice(0, directories) + source.slice(processor);
          const contents = portableEntry.replace(
            initialization,
            `(() => {
          let runtime;
          const load = () => runtime ??= getProcessor(Bun.gunzipSync(Buffer.from("${wasm}", "base64")));
          return Object.assign((...args) => load()(...args), {
            splitBraces: (...args) => load().splitBraces(...args),
            createInteractiveParser: (...args) => load().createInteractiveParser(...args),
          });
        })()`,
          );
          return { contents: "/*! sh-syntax license\n" + license + "\n*/\n" + contents, loader: "js" };
        });
      },
    },
  ],
});
if (!result.success || parserLoads !== 1) throw new Error("Expected a CLI with one embedded shell parser");
verificationScripts.checkLoaded();
for (const entry of entries) if (entry.name !== "cli.js") unlinkSync(join(dist, entry.name));
const outputs = readdirSync(dist, { withFileTypes: true });
if (outputs.length !== 1 || !outputs[0].isFile() || outputs[0].name !== "cli.js")
  throw new Error("Expected exactly one regular file at " + join(dist, "cli.js"));
