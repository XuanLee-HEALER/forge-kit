import { basename, delimiter, isAbsolute, join, resolve } from "node:path";
import { interpreterScript } from "./action-program";
import { localPath } from "../shared/local-files";
import { existsSync, realpathSync, resolveProgram } from "../shared/read-observer";

export function failureParserProgram(program: string, cwd: string) {
  const path = program.includes("/") && !isAbsolute(program) ? localPath(cwd, program) : program;
  // A cwd-dependent PATH would resolve verification and replay to different programs.
  const searchPath = (process.env.PATH ?? "").split(delimiter).filter(isAbsolute).join(delimiter);
  return resolveProgram(path, { cwd, PATH: searchPath });
}

export function failureParserScript(argv: string[], executable?: string) {
  return (
    interpreterScript(argv) ?? (executable ? interpreterScript([executable, ...argv.slice(1)]) : undefined)
  );
}

function forgeEntrypoint(entry: string) {
  if (basename(entry) === "forge" || entry === Bun.main) return true;
  const suffix = /\/(?:src\/bin\/cli\.ts|dist\/cli\.js|\.workbench\/bin\/cli\.js)$/.exec(entry);
  if (!suffix) return false;
  const root = entry.slice(0, suffix.index);
  return suffix[0] === "/.workbench/bin/cli.js"
    ? existsSync(join(root, ".workbench/kit-lock.json"))
    : existsSync(join(root, "kit.toml")) && existsSync(join(root, "bin/forge"));
}

export function failureParserCommandIssue(
  argv: string[],
  inputs: string[] | undefined,
  cwd?: string,
  executable?: string,
) {
  const entry = (arg: string) => {
    if (forgeEntrypoint(arg)) return true;
    if (!cwd) return false;
    const path = resolve(cwd, arg);
    if (forgeEntrypoint(path)) return true;
    try {
      return forgeEntrypoint(realpathSync(path));
    } catch {
      return false;
    }
  };
  if (entry(argv[0]) || (executable && entry(executable)))
    return "recursively invokes Forge; configure the underlying parser";
  const program = basename(executable ?? argv[0]);
  const script = failureParserScript(argv, executable);
  if (script && entry(script)) return "recursively invokes Forge; configure the underlying parser";
  if (program === "env") return "must name the parser executable directly instead of wrapping it with env";
  const shell = ["sh", "bash", "dash", "zsh"].includes(program);
  if (shell && !script && argv.slice(1).some((arg) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg)))
    return "must name a parser script directly; shell -c cannot lock the underlying command";
  const python = /^python(?:\d+(?:\.\d+)?)?$/.test(program);
  const interpreter = shell || ["bun", "node", "ruby", "perl"].includes(program) || python;
  const inline =
    !shell &&
    argv
      .slice(1)
      .some(
        (arg, index) =>
          index < argv.length - 2 &&
          (python ? arg === "-c" : ["-e", "-p", "--eval", "--print"].includes(arg)),
      );
  if (interpreter && !script && argv.slice(1).some((arg) => !arg.startsWith("-") && entry(arg)))
    return "recursively invokes Forge; configure the underlying parser";
  if (interpreter && !script && !inline && !inputs?.length)
    return "must name its interpreter script directly or declare the loader and script files in inputs";
}
