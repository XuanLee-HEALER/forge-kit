import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const installer = join(root, "scripts/install.sh");
const begin = "// BEGIN GENERATED GLOBAL SKILL";
const end = "// END GENERATED GLOBAL SKILL";

/** Compare the checked-in standalone installer against the canonical shared helper bundle. */
export async function checkInstallSkill(write = false) {
  const result = await Bun.build({
    entrypoints: [join(root, "src/skill/standalone.ts")],
    target: "bun",
    format: "cjs",
    minify: true,
  });
  if (!result.success || result.outputs.length !== 1) throw new Error("Cannot bundle global skill installer");
  const bundle = await result.outputs[0].text();
  const generated = `${begin}\nconst skillHelpers = (() => { const module = { exports: {} }; const exports = module.exports;\n${bundle.trim()}(exports, require, module, "", "");\nreturn module.exports; })();\n${end}`;
  const existing = readFileSync(installer, "utf8");
  const start = existing.indexOf(begin);
  const finish = existing.indexOf(end, start);
  if (start < 0 || finish < 0) throw new Error("Missing generated installer boundaries");
  const updated = existing.slice(0, start) + generated + existing.slice(finish + end.length);
  if (write) writeFileSync(installer, updated);
  else if (updated !== existing)
    throw new Error("Global skill installer is stale; run bun scripts/generate-install-skill.ts --write");
}

if (import.meta.main) await checkInstallSkill(process.argv.includes("--write"));
