import { realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { BunPlugin } from "bun";
import type { VerificationScripts } from "./embedded-scripts";

/** Replace only the source accessor module with accessors for the requested compiled programs. */
export function embeddedVerificationPlugin(scripts: Partial<VerificationScripts>) {
  const sourcePath = realpathSync(join(import.meta.dir, "embedded-scripts.ts"));
  const contents = Object.entries(scripts)
    .map(([accessor, source]) => `export const ${accessor} = () => ${JSON.stringify(source)};`)
    .join("\n");
  let loads = 0;
  const plugin: BunPlugin = {
    name: "embedded-verification-scripts",
    setup(builder) {
      builder.onLoad({ filter: /[/\\]embedded-scripts\.ts$/ }, ({ path }) => {
        if (realpathSync(path) !== sourcePath) return;
        loads++;
        return { contents, loader: "js" };
      });
    },
  };
  return {
    plugin,
    checkLoaded() {
      if (loads !== 1) throw new Error("Expected one embedded verification script module");
    },
  };
}

/** Compile a single entry to in-memory JavaScript, with built-in modules supplied by Bun. */
async function compile(entry: string, plugins: BunPlugin[] = []): Promise<string> {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, entry)],
    target: "bun",
    format: "esm",
    minify: true,
    splitting: false,
    sourcemap: "none",
    plugins,
  });
  const [output] = result.outputs;
  if (
    !result.success ||
    result.outputs.length !== 1 ||
    output.kind !== "entry-point" ||
    !output.path.endsWith(".js")
  )
    throw new Error("Expected one compiled JavaScript program for " + basename(entry));
  return output.text();
}

/** Compile supervisor with the group program bundled inside it, plus the independent parser. */
export async function buildVerificationScripts(): Promise<VerificationScripts> {
  const [verificationGroupSource, failureParserSource] = await Promise.all([
    compile("verification-group.ts"),
    compile("../failure-parser/failure-parser-process.ts"),
  ]);
  const group = embeddedVerificationPlugin({ verificationGroupSource });
  const verificationSupervisorSource = await compile("verification-supervisor.ts", [group.plugin]);
  group.checkLoaded();
  return { verificationGroupSource, verificationSupervisorSource, failureParserSource };
}

if (import.meta.main) process.stdout.write(JSON.stringify(await buildVerificationScripts()));
