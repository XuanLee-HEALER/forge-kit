import { lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { atomicWriteFile, withBoundRegularFile } from "../shared/fs-safe";
import {
  readRegistry,
  registryPath,
  setRegistryService,
  uiHost,
  uiPort,
} from "../instance-registry/registry";
import { parseUiPort, resolveUiResources } from "./resources";

const label = "dev.forge-kit.ui";

export type UiCommand = (argv: string[]) => { exitCode: number; stdout: string; stderr: string };

export interface ServiceManagerOptions {
  platform?: NodeJS.Platform;
  uid?: number;
  home?: string;
  registryPath?: string;
  bunPath?: string;
  run?: UiCommand;
  probe?: (url: string) => Promise<unknown>;
}

interface LaunchState {
  loaded: boolean | null;
  running: boolean | null;
  pid: number | null;
}

interface HealthStats {
  instance_count: number | null;
  active_sse_clients: number | null;
  rss_bytes: number | null;
}

export interface ServiceStatus extends HealthStats {
  installed: boolean;
  running: boolean | null;
  pid: number | null;
  url: string;
  ip_url: string;
}

/** Run a management command directly with argv. Callers decide how to summarize failures. */
export const runUiCommand: UiCommand = (argv) => {
  const result = Bun.spawnSync(argv, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  return { exitCode: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
};

async function probeHealth(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(1000), redirect: "error" });
  if (!response.ok) throw new Error("Health probe failed");
  return response.json();
}

function xml(value: string): string {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value))
    throw new Error("Forge UI service paths contain invalid XML characters.");
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;")
    .replaceAll("\r", "&#13;");
}

/** Keep the installation search order while supplying the paths launchd may omit. */
function launchPath(bun: string, requestedBun?: string): string {
  const entries = new Set<string>();
  for (const directory of [
    ...(process.env.PATH ?? "").split(delimiter),
    dirname(bun),
    ...(requestedBun === undefined ? [] : [dirname(resolve(requestedBun))]),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    "/usr/sbin",
    "/sbin",
  ]) {
    if (
      isAbsolute(directory) &&
      !directory.includes(delimiter) &&
      !/[\p{Cc}\p{Cs}\uFFFE\uFFFF]/u.test(directory)
    )
      entries.add(directory);
  }
  return [...entries].join(delimiter);
}

function agentPlist(argv: string[], registry: string, logs: string, path: string): string {
  const args = argv.map((item) => "      <string>" + xml(item) + "</string>").join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
  <dict>
    <key>Label</key><string>${label}</string>
    <key>ProgramArguments</key>
    <array>
${args}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
      <key>FORGE_UI_REGISTRY</key><string>${xml(registry)}</string>
      <key>PATH</key><string>${xml(path)}</string>
    </dict>
    <key>RunAtLoad</key><true/>
    <key>KeepAlive</key><true/>
    <key>StandardOutPath</key><string>${xml(join(logs, "stdout.log"))}</string>
    <key>StandardErrorPath</key><string>${xml(join(logs, "stderr.log"))}</string>
  </dict>
</plist>
`;
}

function metric(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Manage one user LaunchAgent. Filesystem roots, process execution and probing can be isolated. */
export class ServiceManager {
  private readonly platform: NodeJS.Platform;
  private readonly domain: string;
  private readonly target: string;
  private readonly plist: string;
  private readonly logs: string;
  private readonly registry: string;
  private readonly run: UiCommand;
  private readonly probe: (url: string) => Promise<unknown>;

  constructor(private readonly options: ServiceManagerOptions = {}) {
    const home = resolve(options.home ?? process.env.HOME ?? homedir());
    this.platform = options.platform ?? process.platform;
    this.domain = "gui/" + (options.uid ?? process.getuid?.());
    this.target = this.domain + "/" + label;
    this.plist = join(home, "Library", "LaunchAgents", label + ".plist");
    this.logs = join(home, "Library", "Logs", "forge-kit-ui");
    this.registry = resolve(options.registryPath ?? registryPath());
    this.run = options.run ?? runUiCommand;
    this.probe = options.probe ?? probeHealth;
  }

  private requireMacOS(): void {
    if (this.platform !== "darwin")
      throw new Error(
        "Forge UI service management requires macOS. Run forge ui serve for a foreground preview.",
      );
  }

  private agentConfig(): { installed: boolean; port: number | null } {
    try {
      const file = lstatSync(this.plist, { throwIfNoEntry: false });
      if (!file) return { installed: false, port: null };
      if (!file.isFile() || !(file.mode & 0o444)) throw new Error();
      const contents = withBoundRegularFile(this.plist, file, (fd) => readFileSync(fd, "utf8"));
      if (!/<key>\s*Label\s*<\/key>\s*<string>\s*dev\.forge-kit\.ui\s*<\/string>/.test(contents))
        throw new Error();
      const portText = /<string>--port<\/string>\s*<string>(\d+)<\/string>/.exec(contents)?.[1];
      return { installed: true, port: portText ? parseUiPort(portText) : null };
    } catch {
      throw new Error("Cannot inspect the Forge UI LaunchAgent plist. Check its contents and permissions.");
    }
  }

  private launch(...args: string[]): ReturnType<UiCommand> | null {
    try {
      return this.run(["launchctl", ...args]);
    } catch {
      return null;
    }
  }

  /** Inspect the launchd job independently of the on-disk plist or last recorded registry settings. */
  private launchState(): LaunchState {
    const result = this.launch("print", this.target);
    if (result?.exitCode === 0) {
      const pidText = /^\s*pid = (\d+)\s*$/m.exec(result.stdout)?.[1];
      const pid = pidText ? Number(pidText) : null;
      return { loaded: true, running: pid !== null || /^\s*state = running\s*$/m.test(result.stdout), pid };
    }
    if (result && (result.exitCode === 113 || /could not find service|no such service/i.test(result.stderr)))
      return { loaded: false, running: false, pid: null };
    return { loaded: null, running: null, pid: null };
  }

  private failed(action: string, recovery: string): never {
    const installed = this.agentConfig().installed ? "present" : "absent";
    const { loaded } = this.launchState();
    const state = loaded === null ? "unknown" : loaded ? "loaded" : "not loaded";
    throw new Error(
      `Forge UI ${action} failed. LaunchAgent plist is ${installed}; launchd job is ${state}. ${recovery}`,
    );
  }

  /** Bootstrap the built service and persist metadata once launchd accepts the job. */
  install(port = uiPort): void {
    this.requireMacOS();
    parseUiPort(String(port));
    readRegistry(this.registry);
    const kit = resolveUiResources({ install: true });
    const bun = realpathSync(this.options.bunPath ?? process.execPath);
    const contents = agentPlist(
      [bun, kit.entry, "--host", uiHost, "--port", String(port)],
      this.registry,
      this.logs,
      launchPath(bun, this.options.bunPath),
    );
    const { installed } = this.agentConfig();
    const { loaded } = this.launchState();
    if (loaded === null)
      this.failed("install", "Check that launchctl can inspect the current GUI session, then retry.");
    if (loaded && this.bootOut(installed)?.exitCode !== 0)
      this.failed("install", "Run forge ui status, check the existing service, then retry.");
    try {
      mkdirSync(this.logs, { recursive: true, mode: 0o700 });
      mkdirSync(dirname(this.plist), { recursive: true, mode: 0o700 });
      atomicWriteFile(this.plist, contents);
    } catch {
      this.failed("install", "Check LaunchAgents and log directory permissions, then retry.");
    }
    if (this.launch("bootstrap", this.domain, this.plist)?.exitCode !== 0)
      this.failed(
        "bootstrap",
        "Check the current GUI session and Forge UI logs, then retry forge ui install.",
      );
    try {
      setRegistryService(this.registry, { host: uiHost, port, kit_root: kit.root, kit_version: kit.version });
    } catch {
      this.failed("registry update after bootstrap", "Repair the registry and retry forge ui install.");
    }
  }

  private bootOut(installed: boolean) {
    return installed ? this.launch("bootout", this.domain, this.plist) : this.launch("bootout", this.target);
  }

  /** Unload the current job, then remove its actual plist. Registrations remain available. */
  uninstall(): void {
    this.requireMacOS();
    const { installed } = this.agentConfig();
    const { loaded } = this.launchState();
    if (loaded === null)
      this.failed("uninstall", "Check that launchctl can inspect the current GUI session, then retry.");
    if (loaded && this.bootOut(installed)?.exitCode !== 0)
      this.failed("bootout", "Check the current GUI session and retry forge ui uninstall.");
    if (!installed) return;
    try {
      unlinkSync(this.plist);
    } catch {
      this.failed("plist removal", "Check LaunchAgents permissions and retry forge ui uninstall.");
    }
  }

  /** Restart only a service backed by an installed LaunchAgent plist. */
  restart(): void {
    this.requireMacOS();
    if (!this.agentConfig().installed)
      throw new Error("Forge UI is not installed. Run forge ui install first.");
    if (this.launch("kickstart", "-k", this.target)?.exitCode !== 0)
      this.failed(
        "restart",
        "If the job is unloaded, retry forge ui install. Check the GUI session and logs.",
      );
  }

  private async readHealth(ipUrl: string, pid: number | null, port: number): Promise<HealthStats> {
    const empty = { instance_count: null, active_sse_clients: null, rss_bytes: null };
    if (pid === null) return empty;
    try {
      const health = (await this.probe(ipUrl + "/api/health")) as
        | (Partial<HealthStats> & { status: unknown; pid: unknown; host: unknown; port: unknown })
        | null;
      if (
        health?.status !== "running" ||
        health.pid !== pid ||
        health.host !== uiHost ||
        health.port !== port
      )
        return empty;
      return {
        instance_count: metric(health.instance_count),
        active_sse_clients: metric(health.active_sse_clients),
        rss_bytes: metric(health.rss_bytes),
      };
    } catch {
      return empty;
    }
  }

  /** Report actual launchd state and probe only a running job on its configured loopback port. */
  async status(): Promise<ServiceStatus> {
    this.requireMacOS();
    const config = this.agentConfig();
    const { running, pid } = this.launchState();
    let registry: ReturnType<typeof readRegistry> | undefined;
    try {
      registry = readRegistry(this.registry);
    } catch {
      // Unknown registry count is distinct from an empty registry.
    }
    const port = config.port ?? registry?.service.port ?? uiPort;
    const ipUrl = `http://${uiHost}:${port}`;
    const stats = running
      ? await this.readHealth(ipUrl, pid, port)
      : { instance_count: registry?.instances.length ?? null, active_sse_clients: null, rss_bytes: null };
    return {
      installed: config.installed,
      running,
      pid,
      url: `http://forge.localhost:${port}`,
      ip_url: ipUrl,
      ...stats,
    };
  }
}
