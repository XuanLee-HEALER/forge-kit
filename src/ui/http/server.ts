import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { listArtifacts, readArtifact, readArtifactMedia, validTaskId } from "./artifacts";
import { gitChanges } from "../changes/index";
import { instanceCost, taskCost } from "./cost-response";
import { documentationHttp } from "./docs";
import { forbidden, invalidRequest, notFound, taskNotFound, UiError } from "./http-error";
import { InstanceBindings } from "./instance-binding";
import { instancesAt, summarizeInstance } from "../instances";
import { projectMarkdown } from "../markdown/project";
import { ledgerError, withReadLedger } from "../projections/ledger-reader";
import { ProjectionCache } from "../projections/projection-cache";
import { events, verifyChain } from "../projections/projections";
import { overview, task } from "../projections/task-projections";
import {
  type Instance,
  previewInstance,
  registryPath,
  uiHost,
  uiPort,
} from "../../instance-registry/registry";
import { parseUiPort } from "../resources";
import { redactUiText, redactUiValue } from "../../instance-registry/response-redaction";
import { listSessions } from "../sessions/sessions";
import { sessionTranscript, transcriptOptions } from "../sessions/transcript";
import { createSseHub } from "../realtime/sse";

const securityHeaders = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
};

const contentTypes = {
  "index.html": "text/html; charset=utf-8",
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
};
type StaticFile = keyof typeof contentTypes;
type ServerOptions = {
  host: string;
  port: number;
  staticRoot: string;
  docsRoot?: string;
  registryPath: string;
  previewRoot?: string;
};

function json(value: unknown, status = 200): Response {
  return jsonResponse(redactUiValue(value), status);
}

function jsonResponse(value: unknown, status: number): Response {
  const headers: Record<string, string> = { ...securityHeaders, "Cache-Control": "no-store" };
  if (status === 405) headers.Allow = "GET";
  return Response.json(value, { status, headers });
}

/** Restore only validated numeric counters after the uniform response redaction. */
function sessionsResponse(value: ReturnType<typeof listSessions>): Response {
  const safe = redactUiValue(value) as typeof value;
  const counter = (value: unknown) =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const usageCounters = (usage: (typeof value.sessions)[number]["usage"]) => {
    const rate = usage.cache_hit_rate;
    return {
      uncached_input_tokens: counter(usage.uncached_input_tokens),
      cached_input_tokens: counter(usage.cached_input_tokens),
      output_tokens: counter(usage.output_tokens),
      total_tokens: counter(usage.total_tokens),
      cache_hit_rate:
        typeof rate === "number" && Number.isFinite(rate) && rate >= 0 && rate <= 1 ? rate : null,
    };
  };
  for (const [index, session] of safe.sessions.entries()) {
    const observed = value.sessions[index];
    session.usage = usageCounters(observed.usage);
    if (session.subtree && observed.subtree) session.subtree.usage = usageCounters(observed.subtree.usage);
  }
  return jsonResponse(safe, 200);
}

function errorResponse(error: unknown): Response {
  const failure =
    error instanceof UiError
      ? error
      : new UiError(503, "ledger_unavailable", "The requested resource is unavailable. Retry shortly.", true);
  const response = json(
    {
      error: {
        code: failure.code,
        message: failure.message,
        retryable: failure.retryable,
      },
    },
    failure.status,
  );
  if (failure.scope) response.headers.set("X-Forge-Error-Scope", failure.scope);
  return response;
}

/** Require an allowlisted authority and a matching HTTP Origin before checking the method. */
function verifyRequest(request: Request, port: number): void {
  const host = request.headers.get("host")?.toLowerCase();
  const authority = /^(127\.0\.0\.1|localhost|forge\.localhost)(?::([1-9][0-9]*))?$/.exec(host ?? "");
  const origin = request.headers.get("origin")?.toLowerCase();
  if (!authority || Number(authority[2] ?? "80") !== port) throw forbidden();
  const expected = "http://" + authority[1] + (port === 80 ? "" : ":" + port);
  if (origin !== undefined && origin !== expected) throw forbidden();
  if (request.method !== "GET") throw new UiError(405, "method_not_allowed", "Only GET is allowed.");
}

function decodePart(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw invalidRequest("The request contains invalid URL encoding.");
  }
}

function instanceId(raw: string, decoded = false): string {
  const id = decoded ? raw : decodePart(raw);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw invalidRequest("The instance ID is invalid.");
  return id;
}

function taskId(raw: string, decoded = false): string {
  const id = decoded ? raw : decodePart(raw);
  if (!validTaskId(id)) throw invalidRequest("The task ID is invalid.");
  return id;
}

/** Accept only parameters declared by the route, with one value for each and valid URL encoding. */
function query(url: URL, allowed: string[]): URLSearchParams {
  const params = new URLSearchParams();
  if (!url.search) return params;
  for (const field of url.search.slice(1).split("&")) {
    const split = field.indexOf("=");
    const name = decodePart((split < 0 ? field : field.slice(0, split)).replaceAll("+", " "));
    const value = split < 0 ? "" : decodePart(field.slice(split + 1).replaceAll("+", " "));
    if (!allowed.includes(name) || params.has(name)) throw invalidRequest();
    params.set(name, value);
  }
  return params;
}

function eventQuery(url: URL) {
  const params = query(url, ["cursor", "limit", "q", "type"]);
  const positive = (value: string, max: number) => {
    const parsed = Number(value);
    if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > max)
      throw invalidRequest("Use a valid positive cursor or page size.");
    return parsed;
  };
  const rawCursor = params.get("cursor");
  const rawLimit = params.get("limit");
  const q = params.get("q");
  const type = params.get("type");
  if (q?.includes("\0") || type?.includes("\0")) throw invalidRequest();
  return {
    cursor: rawCursor === null ? null : positive(rawCursor, Number.MAX_SAFE_INTEGER),
    limit: rawLimit === null ? 50 : positive(rawLimit, 100),
    q: q?.trim() ? q : null,
    type: type || null,
  };
}

function staticName(parts: string[]): StaticFile {
  if (parts.length === 1 && !parts[0]) return "index.html";
  if (parts.length === 1 && Object.hasOwn(contentTypes, parts[0])) return parts[0] as StaticFile;
  if (
    parts[0] === "w" &&
    (parts.length === 2 ||
      (parts.length === 3 && parts[2] === "cost") ||
      (parts.length === 4 && parts[2] === "tasks"))
  ) {
    instanceId(parts[1]);
    if (parts.length === 4) taskId(parts[3]);
    return "index.html";
  }
  throw notFound();
}

/** Read a built asset by fixed name, with no fallback to paths supplied by the browser. */
function staticBytes(root: string, name: StaticFile): Buffer {
  try {
    const path = join(root, name);
    const checked = lstatSync(path, { bigint: true });
    if (!checked.isFile() || realpathWithin(root, path, { includeRoot: false }) !== path) throw new Error();
    return withBoundRegularFile(path, checked, (fd) => readFileSync(fd));
  } catch {
    throw new UiError(
      503,
      "static_unavailable",
      "Forge UI assets are unavailable. Build the kit and retry.",
      true,
    );
  }
}

function readStatic(root: string, parts: string[]) {
  const name = staticName(parts);
  return new Response(new Uint8Array(staticBytes(root, name)), {
    headers: { ...securityHeaders, "Content-Type": contentTypes[name] },
  });
}

function taskResponse(url: URL, root: string, rawId: string, resource: string): Response {
  const id = taskId(rawId);
  const changes = resource === "changes" || resource === "diff";
  const file = resource === "artifact" || resource === "artifact-media";
  const eventOptions = resource === "events" ? eventQuery(url) : null;
  const params = eventOptions
    ? null
    : query(
        url,
        file
          ? ["scope", "path"]
          : changes
            ? ["repo", "mode", "commit", ...(resource === "diff" ? ["path"] : [])]
            : [],
      );
  const scope = params?.get("scope");
  const path = params?.get("path");
  if (file && (!scope || !path)) throw invalidRequest();
  if (!changes && !file && !["events", "verify-chain", "artifacts", "cost"].includes(resource))
    throw notFound();
  const result = withReadLedger(root, (ledger) => {
    if (!ledger.getTask(id)) throw taskNotFound();
    if (resource === "verify-chain") return verifyChain(ledger, id);
    if (eventOptions) return events(ledger, id, eventOptions);
    if (changes) return gitChanges(ledger, id, params!, resource === "diff");
    return null;
  });
  if (changes) return jsonResponse(result, 200);
  if (resource === "cost") return jsonResponse(taskCost(root, id), 200);
  if (resource === "artifacts") return json(listArtifacts(root, id));
  if (resource === "artifact") {
    const artifact = readArtifact(root, id, scope!, path!);
    const safe = redactUiValue(artifact) as typeof artifact;
    if ("text" in safe && typeof safe.text === "string" && /\.m(?:d|arkdown)$/i.test(path!)) {
      const markdown = projectMarkdown(safe.text);
      if (markdown !== undefined) return jsonResponse({ ...safe, markdown }, 200);
    }
    return jsonResponse(safe, 200);
  }
  if (resource === "artifact-media") {
    const { mime, bytes } = readArtifactMedia(root, id, scope!, path!);
    return new Response(bytes, {
      headers: { ...securityHeaders, "Cache-Control": "no-store", "Content-Type": mime },
    });
  }
  return json(result);
}

/** Resolve session authorization through the same task-scoped request entry as other task resources. */
function taskSessionsResponse(url: URL, instance: Instance, rawTask: string, rest: string[]): Response {
  if (!rest.length) {
    query(url, []);
    return sessionsResponse(listSessions(instance, taskId(rawTask)));
  }
  if (rest.length !== 2 || !rest[0] || rest[1] !== "transcript") throw notFound();
  const id = taskId(rawTask);
  const session = decodePart(rest[0]);
  if (/[\/\\\0]/.test(session) || session === "." || session === "..") throw invalidRequest();
  const options = transcriptOptions(query(url, ["view", "cursor", "limit", "q", "kind"]));
  return jsonResponse(sessionTranscript(instance, id, session, options), 200);
}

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
  const hub = createSseHub(registryFile, preview);
  const instances = () => instancesAt(registryFile, preview);
  const projections = new ProjectionCache();
  const bindings = new InstanceBindings(registryFile, preview, () => projections.invalidate());

  function project(bound: ReturnType<InstanceBindings["get"]>, id?: string): Response {
    const { instance, revision, binding } = bound;
    const key = JSON.stringify([revision, instance.id, binding, id === undefined ? "overview" : "task", id]);
    function read(allowHit: boolean, excluded?: ReadonlySet<string>) {
      const result = withReadLedger(instance.root, (ledger, database) => {
        if (id !== undefined && !ledger.getTask(id)) throw taskNotFound();
        return projections.read(
          ledger,
          database,
          key,
          id,
          () => (id === undefined ? overview(ledger, summarizeInstance(instance, ledger)) : task(ledger, id)),
          allowHit,
          excluded,
        );
      });
      bindings.verify(bound);
      return result;
    }

    let result = read(true);
    let checked = result.check();
    if (result.hit && !checked.stable) {
      result = read(false);
      checked = result.check();
    }
    if (checked.repair) {
      result = read(false, checked.repair);
      checked = result.check();
    }
    if (!checked.stable) throw ledgerError(new Error());
    bindings.verify(bound);
    const response = jsonResponse(result.value, 200);
    response.headers.set("X-Forge-Binding", binding);
    result.publish();
    return response;
  }

  function handle(request: Request, server: Bun.Server<undefined>, url: URL) {
    const [area, group, id, resource, taskKey, taskResource, ...rest] = url.pathname.slice(1).split("/");
    if (area !== "api") return readStatic(staticRoot, url.pathname.slice(1).split("/"));
    if (group === "health" && id === undefined) {
      query(url, []);
      let instance_count: number | null = null;
      try {
        instance_count = instances().length;
      } catch {
        // The service and connection metrics remain available independently of the registry.
      }
      return json({
        status: "running",
        pid: process.pid,
        host,
        port: server.port,
        rss_bytes: process.memoryUsage.rss(),
        active_sse_clients: hub.activeClients,
        instance_count,
      });
    }
    if (group === "events" && id === undefined) {
      const params = query(url, ["instance", "task"]);
      const selection = params.get("instance");
      const selected = selection === null ? null : instanceId(selection, true);
      const taskSelection = params.get("task");
      if (taskSelection !== null && selected === null) throw invalidRequest();
      const selectedTask = taskSelection === null ? null : taskId(taskSelection, true);
      const stream = hub.subscribe(
        selected,
        request.headers.get("last-event-id"),
        request.signal,
        selectedTask,
      );
      server.timeout(request, 0);
      return new Response(stream, {
        headers: {
          ...securityHeaders,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
    if (group !== "instances") throw notFound();
    if (id === undefined) {
      query(url, []);
      const registered = bindings.list();
      const response = json({ instances: registered.map(({ instance }) => summarizeInstance(instance)) });
      response.headers.set("X-Forge-Binding", registered.map(({ binding }) => binding).join(","));
      return response;
    }
    const sessionsRoute = resource === "tasks" && taskKey !== undefined && taskResource === "sessions";
    if ((!sessionsRoute && rest.length) || (taskResource !== undefined && !taskResource)) throw notFound();
    const bound = bindings.get(instanceId(id));
    const { instance, binding } = bound;
    let response: Response;
    if (resource === "overview" && taskKey === undefined) {
      query(url, []);
      return project(bound);
    } else if (resource === "cost" && taskKey === undefined) {
      response = jsonResponse(instanceCost(instance.root, query(url, ["days"]).get("days")), 200);
    } else if (sessionsRoute) {
      response = taskSessionsResponse(url, instance, taskKey, rest);
    } else if (resource === "tasks" && taskKey !== undefined) {
      if (taskResource === undefined) {
        const id = taskId(taskKey);
        query(url, []);
        return project(bound, id);
      } else response = taskResponse(url, instance.root, taskKey, taskResource);
    } else throw notFound();

    bindings.verify(bound);
    response.headers.set("X-Forge-Binding", binding);
    return response;
  }

  const server = Bun.serve({
    hostname: host,
    port,
    reusePort: false,
    development: false,
    ...documentationHttp(docsRoot, verifyRequest, handle, errorResponse),
    error: errorResponse,
  });
  const stop = server.stop.bind(server);
  server.stop = (closeActiveConnections?: boolean) => {
    hub.close();
    projections.close();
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

if (import.meta.main) {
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
