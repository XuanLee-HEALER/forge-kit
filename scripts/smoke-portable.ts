import { type ChildProcess, spawn } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkVersion } from "./check-version";
import { mockUnavailableRex } from "./test-environment";

const root = join(import.meta.dir, "..");
const systemPath = "/usr/bin:/bin:/usr/sbin:/sbin";
const host = "127.0.0.1";

type Command = {
  child: ChildProcess;
  exited: Promise<number | null>;
  stdout: string;
  stderr: string;
  done: boolean;
};

function launch(argv: string[], cwd: string, env: NodeJS.ProcessEnv): Command {
  const child = spawn(argv[0], argv.slice(1), {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const command: Command = {
    child,
    done: false,
    stdout: "",
    stderr: "",
    exited: Promise.resolve(null),
  };
  child.stdout?.on("data", (data: Buffer) => {
    command.stdout += data.toString();
  });
  child.stderr?.on("data", (data: Buffer) => {
    command.stderr += data.toString();
  });
  command.exited = new Promise((resolve) => {
    child.on("error", (error) => {
      command.stderr += error.message;
    });
    child.once("close", (code) => {
      command.done = true;
      resolve(code);
    });
  });
  return command;
}

function commandExited(command: Command): boolean {
  return command.done || command.child.exitCode !== null || command.child.signalCode !== null;
}

/** Signal the smoke command's process group, falling back to its live child on a permission error. */
function signalGroup(command: Command, signal: NodeJS.Signals | 0): boolean {
  const pid = command.child.pid;
  if (command.done || !pid) return false;
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code !== "EPERM") throw error;
    if (commandExited(command)) return false;
    try {
      process.kill(pid, signal);
      return true;
    } catch (fallbackError) {
      const fallbackCode = (fallbackError as NodeJS.ErrnoException).code;
      if (fallbackCode === "ESRCH" || (fallbackCode === "EPERM" && commandExited(command))) return false;
      throw fallbackError;
    }
  }
}

async function stop(command: Command): Promise<void> {
  if (signalGroup(command, "SIGTERM")) {
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && signalGroup(command, 0)) await Bun.sleep(50);
    if (Date.now() >= deadline) signalGroup(command, "SIGKILL");
  }
  await command.exited;
}

/** Obtain an ephemeral loopback port. The health PID is checked after binding to detect races. */
async function availablePort(): Promise<number> {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close((error) => {
        if (error) reject(error);
        else if (!port) reject(new Error("Failed to select loopback port"));
        else resolve(port);
      });
    });
  });
}

function serviceOwnsPid(command: Command, pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid < 1) return false;
  const result = Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return result.exitCode === 0 && Number(result.stdout.toString().trim()) === command.child.pid;
}

/** Require startup by our process, then verify both endpoints on that same server. */
async function checkService(command: Command, port: number): Promise<void> {
  const url = "http://" + host + ":" + port;
  const deadline = Date.now() + 15000;
  while (!command.done && !command.stdout.includes("Forge UI listening on " + url + " ")) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for Forge UI");
    await Bun.sleep(50);
  }
  if (command.done) throw new Error("Forge UI exited before becoming ready");
  const health = await fetch(url + "/api/health", { redirect: "manual", signal: AbortSignal.timeout(3000) });
  if (health.status !== 200) throw new Error("/api/health returned HTTP " + health.status);
  const healthBody = (await health.json()) as { pid?: unknown };
  if (!serviceOwnsPid(command, healthBody.pid)) throw new Error("Unexpected Forge UI process");
  console.log("/api/health HTTP 200");
  const docs = await fetch(url + "/docs/", { redirect: "manual", signal: AbortSignal.timeout(3000) });
  if (docs.status !== 200) throw new Error("/docs/ returned HTTP " + docs.status);
  await docs.arrayBuffer();
  if (command.done) throw new Error("Forge UI exited during smoke");
  console.log("/docs/ HTTP 200");
}

/** Exercise the distributed launcher in an isolated installation and workbench. */
async function smokePortable(): Promise<void> {
  const version = checkVersion(root);
  const output = join(root, "dist-release");
  const archive = join(output, "forge-kit-v" + version + "-darwin.tar.gz");
  const temporary = mkdtempSync(join(tmpdir(), "forge-portable-smoke-"));
  const home = join(temporary, "home");
  const workbench = join(temporary, "workbench");
  const prefix = join(temporary, "install");
  const binDir = join(temporary, "bin");
  const forge = join(binDir, "forge");
  const mockBin = join(temporary, "mock-bin");
  const env = {
    PATH: [mockBin, dirname(process.execPath), systemPath].join(":"),
    HOME: home,
    TMPDIR: join(temporary, "tmp"),
    XDG_CONFIG_HOME: join(temporary, "config"),
    XDG_CACHE_HOME: join(temporary, "cache"),
    XDG_DATA_HOME: join(temporary, "data"),
    XDG_STATE_HOME: join(temporary, "state"),
    CODEX_HOME: join(temporary, "codex"),
    FORGE_UI_REGISTRY: join(temporary, "registry.json"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(temporary, "gitconfig"),
    LC_ALL: "C",
  };
  let active: Command | undefined;
  let interruptSignal: NodeJS.Signals | undefined;
  const handleSignal = (signal: NodeJS.Signals) => {
    interruptSignal = signal;
    if (active) signalGroup(active, "SIGTERM");
  };
  const onInterrupt = () => handleSignal("SIGINT");
  const onTerminate = () => handleSignal("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);

  async function step(label: string, argv: string[]): Promise<string> {
    if (interruptSignal) throw new Error("Portable smoke interrupted");
    const command = launch(argv, workbench, env);
    active = command;
    const timeout = setTimeout(() => signalGroup(command, "SIGKILL"), 60000);
    try {
      const code = await command.exited;
      if (code !== 0 || interruptSignal)
        throw new Error(label + " failed (exit " + code + ")\n" + command.stdout + command.stderr);
      console.log(label + " passed");
      return command.stdout;
    } finally {
      clearTimeout(timeout);
      await stop(command);
      active = undefined;
    }
  }

  function checkGlobalSkillAbsent(): void {
    for (const directory of [
      join(env.CODEX_HOME, "skills/forge-kit"),
      join(home, ".codex/skills/forge-kit"),
      join(home, ".agents/skills/forge-kit"),
      join(workbench, ".agents/skills/forge-kit"),
      join(workbench, ".codex/skills/forge-kit"),
      join(workbench, "global-skills"),
    ]) {
      if (lstatSync(directory, { throwIfNoEntry: false }))
        throw new Error("Unexpected global Skill projection: " + directory);
    }
  }

  let failed = false;
  function reportCleanupError(error: unknown): void {
    if (!failed) {
      failed = true;
      throw error;
    }
    console.error("Portable smoke cleanup failed:", error instanceof Error ? error.message : String(error));
  }
  try {
    for (const directory of [home, workbench, env.TMPDIR, env.CODEX_HOME]) mkdirSync(directory);
    mockUnavailableRex(mockBin);
    await step("git init", ["/usr/bin/git", "init", "--quiet", workbench]);
    await step("install --local", [
      "/bin/bash",
      join(root, "scripts", "install.sh"),
      "--local",
      archive,
      "--sha256",
      archive + ".sha256",
      "--version",
      version,
      "--prefix",
      prefix,
      "--bin-dir",
      binDir,
      "--skip-codex-skill",
    ]);
    checkGlobalSkillAbsent();
    const installed = await step("forge --version", [forge, "--version"]);
    if (installed.trim() !== version) throw new Error("Installed version mismatch: " + installed.trim());
    await step("forge init --no-ui-register", [forge, "init", workbench, "--no-ui-register"]);
    checkGlobalSkillAbsent();
    await step("forge sync --no-ui-register", [forge, "sync", workbench, "--no-ui-register"]);
    checkGlobalSkillAbsent();
    const doctor = await step("forge doctor --json", [forge, "doctor", workbench, "--json"]);
    if (JSON.parse(doctor).ok !== true) throw new Error("Forge doctor did not report ok=true: " + doctor);
    console.log("Doctor ok=true");

    const port = await availablePort();
    if (interruptSignal) throw new Error("Portable smoke interrupted");
    active = launch([forge, "ui", "serve", "--cwd", workbench, "--port", String(port)], workbench, env);
    await checkService(active, port);
    if (interruptSignal) throw new Error("Portable smoke interrupted");
  } catch (error) {
    failed = true;
    if (active) console.error(active.stderr || active.stdout);
    throw error;
  } finally {
    try {
      if (active) await stop(active);
    } catch (error) {
      reportCleanupError(error);
    } finally {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
      try {
        rmSync(temporary, { recursive: true, force: true });
      } catch (error) {
        reportCleanupError(error);
      }
    }
  }
  if (interruptSignal) throw new Error("Portable smoke interrupted");
  console.log("Portable smoke passed for " + version);
}

try {
  await smokePortable();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
