import { realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { documentationHttp } from "./docs";
import { invalidRequest, notFound, UiError } from "./http-error";
import { InstanceBindings } from "./instance-binding";
import type { InstanceSummary } from "../instances";
import { unknownHealth } from "../projections/blueprint";
import { previewInstance, registryPath, uiHost, uiPort } from "../../instance-registry/registry";
import { parseUiPort } from "../resources";
import { redactUiText } from "../../instance-registry/response-redaction";
import { createSseHub } from "../realtime/sse";
import { ReadModel } from "../read-model/model";
import { workerEntry } from "../read-model/worker";
import type { DirectResource } from "../read-model/protocol";
import { json, securityHeaders, errorResponse } from "./response";
import {
  verifyRequest,
  query,
  instanceId,
  taskId,
  archivedQuery,
  decodePart,
  legacyQuery,
} from "./validation";
import { contentTypes, type StaticFile, readStatic, staticBytes } from "./static";
type ServerOptions = {
  host: string;
  port: number;
  staticRoot: string;
  docsRoot?: string;
  registryPath: string;
  previewRoot?: string;
};

/** Start the local UI with a stop method that also disposes event streams and watchers. */
export function startUiServer(options: ServerOptions): Bun.Server<undefined> {
  const { host, port } = options;
  if (host !== uiHost) throw new Error("Forge UI must bind to 127.0.0.1.");
  // A programmatic caller can let Bun select a free port for an isolated server.
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid Forge UI port.");
  const staticRoot = resolve(options.staticRoot);
  const docsRoot = resolve(options.docsRoot ?? join(dirname(staticRoot), "docs"));
  const registryFile = resolve(options.registryPath);
  const preview = options.previewRoot === undefined ? undefined : previewInstance(options.previewRoot);
  const bindings = new InstanceBindings(registryFile, preview, (id) => model.invalidate(id));
  const model = new ReadModel(
    (bound) => bindings.verify(bound),
    (id, resource, task, refreshedAt) => hub.updated(id, resource, task, refreshedAt),
    (id) => hub.revoke(id),
    import.meta.path,
  );
  let knownCount: number | null = null;
  let warmed = new Set<string>();
  async function refreshRegistry() {
    try {
      if (!preview) await model.registry(registryFile);
      const registered = bindings.list();
      knownCount = registered.length;
      hub.updateBindings(registered);
      const current = new Set<string>();
      for (const bound of registered) {
        const key = JSON.stringify([bound.revision, bound.binding, bound.database]);
        current.add(key);
        if (!warmed.has(key)) void model.read(bound, "instance").catch(() => {});
      }
      warmed = current;
      return registered;
    } catch (error) {
      knownCount = null;
      warmed.clear();
      hub.updateBindings(null);
      throw error;
    }
  }
  const hub = createSseHub(registryFile, preview, bindings, model, refreshRegistry);

  async function handle(request: Request, server: Bun.Server<undefined>, url: URL) {
    const [area, group, id, resource, taskKey, taskResource, ...rest] = url.pathname.slice(1).split("/");
    if (area !== "api") return readStatic(staticRoot, url.pathname.slice(1).split("/"));
    for (const part of url.pathname.slice(1).split("/")) decodePart(part);
    if (group === "health" && id === undefined) {
      query(url, []);
      return json({
        status: "running",
        pid: process.pid,
        host,
        port: server.port,
        rss_bytes: process.memoryUsage.rss(),
        active_sse_clients: hub.activeClients,
        instance_count: knownCount,
      });
    }
    if (group === "events" && id === undefined) {
      const params = query(url, ["instance", "task"]);
      const selection = params.get("instance");
      const selected = selection === null ? null : instanceId(selection, true);
      const taskSelection = params.get("task");
      if (taskSelection !== null && selected === null) throw invalidRequest();
      const selectedTask = taskSelection === null ? null : taskId(taskSelection, true);
      server.timeout(request, 0);
      const stream = await hub.subscribe(
        selected,
        request.headers.get("last-event-id"),
        request.signal,
        selectedTask,
      );
      return new Response(stream, {
        headers: {
          ...securityHeaders,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    // Read model and L3 jobs have their own bounded deadlines, including queue time.
    // Bun must allow that work to report its retryable HTTP error envelope.
    if (group === "instances" || group === "home") server.timeout(request, 0);
    if ((group === "instances" || group === "home") && id === undefined) {
      query(url, []);
      const registered = await refreshRegistry();
      const instances = await Promise.all(
        registered.map(async (bound) => {
          try {
            if (group === "home") {
              const value = await model.read(bound, "home", {}, true);
              return { ...value, binding: bound.binding };
            }
            return await model.run(bound, "instance");
          } catch (error) {
            // A failed worker read leaves this instance unknown while preserving the other rows.
            bindings.verify(bound);
            const { id, name, root } = bound.instance;
            const metadata: InstanceSummary = {
              id,
              name,
              root,
              online: null,
              active_task_count: null,
              kit_version: null,
              unavailable_reason:
                error instanceof UiError
                  ? error.message
                  : "The requested resource is unavailable. Retry shortly.",
            };
            if (group !== "home") return metadata;
            return {
              ...metadata,
              binding: bound.binding,
              health: unknownHealth(metadata),
              active_tasks: null,
              archived_count: null,
              attention_count: null,
              freshness: { stale: true, refreshing: false, refreshed_at: null },
            };
          }
        }),
      );
      for (const bound of registered) bindings.verify(bound);
      const response = json({ instances });
      response.headers.set("X-Forge-Binding", registered.map(({ binding }) => binding).join(","));
      return response;
    }
    if (group !== "instances") throw notFound();
    const sessionsRoute = resource === "tasks" && taskKey !== undefined && taskResource === "sessions";
    if ((!sessionsRoute && rest.length) || (taskResource !== undefined && !taskResource)) throw notFound();
    const bound = bindings.get(instanceId(id));
    const { binding } = bound;
    let response: Response;
    let task: string | undefined;
    let session: string | undefined;
    let background: string | undefined;
    if (
      (resource === "overview" || resource === "workspace" || resource === "blueprint") &&
      taskKey === undefined
    ) {
      query(url, []);
      response = json(await model.read(bound, resource));
    } else if (resource === "archived" && taskKey === undefined) {
      response = json(await model.read(bound, "archived", archivedQuery(url)));
    } else if (resource === "cost" && taskKey === undefined) {
      query(url, ["days"]);
      background = "cost";
    } else if (resource === "tasks" && taskKey !== undefined) {
      task = taskId(taskKey);
      if (taskResource === undefined || taskResource === "workflow") {
        query(url, []);
        response = json(await model.read(bound, taskResource ?? "task", { taskId: task }));
      } else {
        background = taskResource;
        if (sessionsRoute) {
          if (rest.length) {
            if (rest.length !== 2 || !rest[0] || rest[1] !== "transcript") throw notFound();
            session = decodePart(rest[0]);
            if (/[/\\\0]/.test(session) || session === "." || session === "..") throw invalidRequest();
            background = "transcript";
            session = rest[0];
          }
        } else if (
          ![
            "changes",
            "diff",
            "artifact",
            "artifact-media",
            "artifacts",
            "events",
            "verify-chain",
            "cost",
          ].includes(background)
        )
          throw notFound();
      }
    } else throw notFound();

    if (background) {
      legacyQuery(url, background, task !== undefined);
      const result = await model.run<{ status: number; headers: [string, string][]; body: string }>(
        bound,
        background as DirectResource,
        { taskId: task, query: url.search, session },
      );
      response = new Response(new Uint8Array(Buffer.from(result.body, "base64")), {
        status: result.status,
        headers: result.headers,
      });
    }
    bindings.verify(bound);
    response!.headers.set("X-Forge-Binding", binding);
    return response!;
  }

  let server: Bun.Server<undefined>;
  try {
    server = Bun.serve({
      hostname: host,
      port,
      reusePort: false,
      development: false,
      ...documentationHttp(docsRoot, verifyRequest, handle, errorResponse),
      error: errorResponse,
    });
  } catch (error) {
    hub.close();
    model.close();
    throw error;
  }
  try {
    const initial = bindings.list();
    knownCount = initial.length;
    hub.updateBindings(initial);
  } catch {
    knownCount = null;
  }
  hub.start();
  void refreshRegistry().catch(() => {});
  const registryTimer = preview
    ? undefined
    : setInterval(() => {
        void refreshRegistry().catch(() => {});
      }, 1000);
  const stop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    hub.close();
    clearInterval(registryTimer);
    model.close();
    return stop(closeActiveConnections);
  };
  return server;
}

/** Parse only independent server launch arguments and report fixed startup diagnostics. */
function runEntry(argv: string[]) {
  let host: string = uiHost;
  let port = uiPort;
  let previewRoot: string | undefined;
  const seen = new Set<string>();
  for (let index = 0; index < argv.length; index += 2) {
    const option = argv[index];
    const value = argv[index + 1];
    if (!value || value.startsWith("--") || seen.has(option))
      throw new Error("Invalid Forge UI server arguments.");
    seen.add(option);
    if (option === "--host") host = value;
    else if (option === "--port") port = parseUiPort(value);
    else if (option === "--cwd") previewRoot = value;
    else throw new Error("Invalid Forge UI server arguments.");
  }
  const staticRoot = realpathSync(
    resolve(import.meta.dir, import.meta.file === "server.ts" ? "../../../dist/ui" : "ui"),
  );
  for (const name of Object.keys(contentTypes) as StaticFile[]) staticBytes(staticRoot, name);
  const bunDirectory = dirname(process.execPath);
  const path = process.env.PATH;
  if (path === undefined) process.env.PATH = bunDirectory;
  else if (!path.split(delimiter).includes(bunDirectory)) process.env.PATH = path + delimiter + bunDirectory;
  const server = startUiServer({ host, port, staticRoot, registryPath: registryPath(), previewRoot });
  console.log(
    `Forge UI listening on http://${uiHost}:${server.port} (http://forge.localhost:${server.port})`,
  );
}

if (import.meta.main && !workerEntry()) {
  try {
    runEntry(process.argv.slice(2));
  } catch (error) {
    const { code, message } = error as NodeJS.ErrnoException;
    const diagnostic =
      code === "EADDRINUSE"
        ? "The Forge UI port is already in use. Choose another port."
        : code === "ENOENT" || code === "ENOTDIR" || code === "EACCES"
          ? "Forge UI assets are unavailable. Build the kit with bun run build or correct FORGE_KIT_ROOT."
          : /^Invalid Forge UI |^Forge UI must bind |^Forge UI assets |^Cannot identify a workbench/.test(
                message ?? "",
              )
            ? message!
            : "Forge UI could not start. Check the port and kit resources.";
    console.error(redactUiText(diagnostic));
    process.exitCode = 1;
  }
}
