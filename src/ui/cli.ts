import { findWorkbenchRoot } from "../workbench/config";
import {
  instanceOnline,
  pruneRegistry,
  readRegistry,
  registerInstance,
  registrationRoot,
  registryPath,
  uiHost,
  unregisterInstance,
} from "./registry";
import { parseUiPort, resolveUiResources } from "./resources";
import { redactUiText, redactUiValue } from "./response-redaction";
import { runUiCommand, ServiceManager } from "./service";

function writeJson(value: unknown): void {
  console.log(JSON.stringify(redactUiValue(value), null, 2));
}

function text(value: string): string {
  // Redact first so terminal escapes cannot conceal line or credential boundaries.
  return redactUiText(value).replace(/[\x00-\x1f\x7f]/g, (ch) => JSON.stringify(ch).slice(1, -1));
}

function currentRoot(directory?: string): string {
  return directory ?? findWorkbenchRoot();
}

/** Launch the separately built server and forward process signals to it. */
export async function serveUi(options: { host?: string; port?: string; cwd?: string }): Promise<void> {
  const host = options.host ?? uiHost;
  if (host !== uiHost) throw new Error("Forge UI only listens on 127.0.0.1.");
  const port = parseUiPort(options.port);
  const { entry } = resolveUiResources();
  const child = Bun.spawn(
    [
      process.execPath,
      entry,
      "--host",
      host,
      "--port",
      String(port),
      ...(options.cwd === undefined ? [] : ["--cwd", options.cwd]),
    ],
    { stdin: "ignore", stdout: "inherit", stderr: "inherit" },
  );
  const interrupt = () => child.kill("SIGINT");
  const terminate = () => child.kill("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  try {
    process.exitCode = await child.exited;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

/** Install the user LaunchAgent using the selected port. */
export function installUi(options: { port?: string }): void {
  new ServiceManager().install(parseUiPort(options.port));
  console.log("Installed and loaded the Forge UI LaunchAgent.");
}

/** Unload and remove the user LaunchAgent. */
export function uninstallUi(): void {
  new ServiceManager().uninstall();
  console.log("Forge UI LaunchAgent is uninstalled.");
}

/** Restart the installed user LaunchAgent. */
export function restartUi(): void {
  new ServiceManager().restart();
  console.log("Restarted the Forge UI LaunchAgent.");
}

/** Print launchd and health state, using unknown for metrics that could not be observed. */
export async function statusUi(options: { json?: boolean }): Promise<void> {
  const status = await new ServiceManager().status();
  if (options.json) {
    writeJson(status);
    return;
  }
  console.log(`Installed: ${status.installed ? "yes" : "no"}
Running: ${status.running === null ? "unknown" : status.running ? "yes" : "no"}
PID: ${status.pid ?? "unknown"}
URL: ${status.url}
IP URL: ${status.ip_url}
Instances: ${status.instance_count ?? "unknown"}
Active SSE clients: ${status.active_sse_clients ?? "unknown"}
RSS (bytes): ${status.rss_bytes ?? "unknown"}`);
}

/** Register the selected workbench regardless of automatic registration settings. */
export function registerUi(directory?: string): void {
  const instance = registerInstance(registryPath(), currentRoot(directory));
  console.log(`Registered ${text(instance.name)} (${instance.id}).`);
}

/** Remove a registration by its canonical root. */
export function unregisterUi(directory?: string): void {
  const instance = unregisterInstance(registryPath(), currentRoot(directory));
  console.log(
    instance ? `Unregistered ${text(instance.name)} (${instance.id}).` : "Workbench is not registered.",
  );
}

/** List registry entries with independently observed online status. */
export function listUi(options: { json?: boolean }): void {
  const { instances } = readRegistry(registryPath());
  const listed = instances.map((instance) => ({ ...instance, online: instanceOnline(instance.root) }));
  if (options.json) {
    writeJson({ instances: listed });
    return;
  }
  if (!listed.length) console.log("No workbenches registered.");
  for (const instance of listed) {
    const state = instance.online === null ? "unknown" : instance.online ? "online" : "offline";
    console.log(`${instance.id}  ${text(instance.name)}  ${text(instance.root)}  ${state}`);
  }
}

/** Remove confirmed missing roots and print the number removed. */
export function pruneUi(): void {
  const removed = pruneRegistry(registryPath());
  console.log(`Removed ${removed.length} offline Forge UI registration(s).`);
}

/** Open the workbench page in the default browser using the registry's configured service port. */
export function openUi(directory: string | undefined, options: { uiRegister?: boolean }): void {
  const path = registryPath();
  const root = currentRoot(directory);
  const registry = readRegistry(path);
  const instance =
    options.uiRegister === false
      ? registry.instances.find((entry) => entry.root === registrationRoot(root))
      : registerInstance(path, root);
  if (!instance) throw new Error("Workbench is not registered. Run forge ui register first.");
  const url = `http://forge.localhost:${registry.service.port}/w/${instance.id}`;
  const launcher =
    process.platform === "darwin"
      ? ["open"]
      : process.platform === "win32"
        ? ["rundll32", "url.dll,FileProtocolHandler"]
        : ["xdg-open"];
  try {
    if (runUiCommand([...launcher, url]).exitCode === 0) return;
  } catch {
    // Print the verified loopback URL without relaying the launcher's output.
  }
  throw new Error(`Cannot open the default browser. Open ${url} manually.`);
}
