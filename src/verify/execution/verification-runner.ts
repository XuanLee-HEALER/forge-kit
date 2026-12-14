import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createTemporaryDirectory } from "../isolation/verification-temp";

type Runtime = "bun" | "node";

const isNestedAction = (arg?: string) => arg === "verify" || arg === "ship";

/** Recognize the current installed entry and the source or bundle of another Forge checkout. */
function isForgeEntry(arg: string | undefined, cwd: string, root: string): boolean {
  if (!arg || arg === "-") return false;
  let script: string;
  if (arg.startsWith("file:")) {
    try {
      script = fileURLToPath(arg);
    } catch {
      return false;
    }
  } else script = resolve(cwd, arg);
  if (!existsSync(script) || !statSync(script).isFile()) return false;
  const actual = realpathSync(script);
  for (const entry of [process.argv[1], join(root, ".workbench/bin/cli.js")]) {
    if (entry && existsSync(entry) && realpathSync(entry) === actual) return true;
  }
  const kit = actual.replace(/\/(?:src\/bin\/cli\.ts|dist\/cli\.js)$/, "");
  return (
    kit !== actual &&
    existsSync(join(kit, "kit.toml")) &&
    /^name\s*=\s*"forge-kit"\s*$/m.test(readFileSync(join(kit, "kit.toml"), "utf8"))
  );
}

/** Inspect executable headers before invoking a runtime for option metadata. */
function nativeRunner(file: string): boolean {
  const fd = openSync(file, "r");
  try {
    const header = Buffer.alloc(4);
    if (readSync(fd, header, 0, header.length, 0) !== header.length) return false;
    // Executables on Linux, Darwin and Windows. Never query a user-named script.
    return /^(?:7f454c46|cafebabe|bebafeca|cafebabf|bfbafeca|feedfac[ef]|c[ef]faedfe|4d5a)/.test(
      header.toString("hex"),
    );
  } finally {
    closeSync(fd);
  }
}

/** Discover value-taking flags in the selected native runtime’s help, isolated from caller inputs. */
function runtimeValueOptions(runtime: Runtime, real: string): Set<string> | undefined {
  // The caller selected this native runtime, which may differ from the default on PATH.
  // Query its help in an empty directory without caller arguments or environment.
  const cwd = createTemporaryDirectory(process.cwd());
  try {
    const help = Bun.spawnSync(runtime === "bun" ? [real, "run", "--help"] : [real, "--help"], {
      cwd,
      env: { HOME: cwd, XDG_CONFIG_HOME: cwd, PATH: "", NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: 2_000,
    });
    if (help.exitCode !== 0) return;
    const flags = new Set<string>();
    for (const line of help.stdout.toString().split("\n")) {
      const declaration = /^\s+(-[-\w]+(?:,\s+-[-\w]+)*)=\S+/.exec(line)?.[1];
      if (!declaration) continue;
      // These optional values use =value. The next argv item is the program.
      if (
        runtime === "node"
          ? declaration.split(", ").includes("--config-file")
          : /(?:--inspect(?:-wait|-brk)?|--config)$/.test(declaration)
      )
        continue;
      for (const flag of declaration.split(/,\s+/)) flags.add(flag);
    }
    return flags.size ? flags : undefined;
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

/** Reject nested verify and ship entry points, accounting for interpreter options and Bun cwd changes. */
function recursiveRuntime(
  argv: string[],
  dir: string,
  root: string,
  real: string,
  runtime: Runtime,
): boolean {
  // Only a candidate Forge path followed by a protected action can require a metadata query.
  const cwds = new Set([dir]);
  if (runtime === "bun") {
    for (const [i, arg] of argv.entries()) {
      if (arg === "--cwd" && argv[i + 1]) cwds.add(resolve(dir, argv[i + 1]));
      else if (arg.startsWith("--cwd=")) cwds.add(resolve(dir, arg.slice(6)));
    }
  }
  /** Check candidate script paths in cwd declaration order. */
  function matchesForgeEntry(arg: string) {
    for (const cwd of cwds) if (isForgeEntry(arg, cwd, root)) return true;
    return false;
  }
  if (!argv.some((arg, i) => i > 0 && isNestedAction(argv[i + 1]) && matchesForgeEntry(arg))) return false;
  if (!nativeRunner(real)) return false;

  let cwd = dir,
    i = 1,
    bunRun = false;
  let takesValue: Set<string> | undefined;
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      i++;
      break;
    }
    const option = arg.split("=", 1)[0];
    if (
      arg === "-" ||
      ["-e", "-p", "--eval", "--print"].includes(option) ||
      (runtime === "node" && option === "--run")
    )
      return false;
    if (runtime === "bun") {
      if (arg === "run" && !bunRun) {
        bunRun = true;
        continue;
      }
      if (arg === "--cwd" && argv[i + 1]) {
        cwd = resolve(dir, argv[++i]);
        continue;
      }
      if (arg.startsWith("--cwd=")) {
        cwd = resolve(dir, arg.slice(6));
        continue;
      }
    }
    if (!arg.startsWith("-")) break;
    if (arg.includes("=")) continue;
    takesValue ??= runtimeValueOptions(runtime, real);
    if (!takesValue) return true;
    if (takesValue.has(runtime === "node" ? arg.replaceAll("_", "-") : arg)) i++;
  }
  return isNestedAction(argv[i + 1]) && isForgeEntry(argv[i], cwd, root);
}

/** Resolve a targeted executable, rejecting no-ops and protected workflow recursion. */
export function executableFor(argv: string[], dir: string, root: string, env: NodeJS.ProcessEnv) {
  if (!argv[0] || argv.some((arg) => arg.includes("\0"))) return;
  const path = Bun.which(argv[0], { cwd: dir, PATH: env.PATH });
  if (!path) return;
  const real = realpathSync(path);
  if (!statSync(real).isFile()) return;
  accessSync(real, constants.X_OK);
  const names = [basename(real), basename(argv[0])];
  if (names.some((name) => ["true", "false", ":", "echo", "printf"].includes(name))) return;
  if (names.includes("forge") && isNestedAction(argv[1])) return;
  const runtime = names.find((name): name is Runtime => name === "bun" || name === "node");
  if (runtime && recursiveRuntime(argv, dir, root, real, runtime)) return;
  return path;
}
