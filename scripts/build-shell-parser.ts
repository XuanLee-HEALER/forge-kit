import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Embed the locked parser and its license once per bundle; initialize WASM only on use. */
export function embeddedShellParser() {
  const parserEntry = import.meta.resolve("sh-syntax/sync");
  let parserLoads = 0;
  const plugin: Bun.BunPlugin = {
    name: "embedded-shell-parser",
    setup(builder) {
      // Resolve lazy CommonJS callers to the same portable entry as ESM imports.
      builder.onResolve({ filter: /^sh-syntax\/sync$/ }, ({ kind }) => {
        if (kind === "require-call") return { path: fileURLToPath(parserEntry) };
      });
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
  };
  return {
    plugin,
    checkLoaded(bundle: string) {
      if (parserLoads !== 1) throw new Error("Expected " + bundle + " with one embedded shell parser");
    },
  };
}
