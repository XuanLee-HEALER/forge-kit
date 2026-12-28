import { expect } from "bun:test";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { type Browser, chromium, type Page, type Request } from "playwright-core";
import { buildUi } from "../../scripts/build-ui";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { sandbox } from "../helpers/sandbox";
import {
  archiveTask,
  childSession,
  cipherSecret,
  mainSession,
  markdown,
  missingSession,
  outputSecret,
  primaryTask,
  toolSecret,
  unknownSession,
} from "./browser-content";
import { writeFixtureFile } from "./http-fixture";
import { serviceProcess } from "./service-process";
import {
  message,
  row,
  sessionFixture,
  taskWithSession,
  timestamp,
  toolCall,
  toolOutput,
  turn,
} from "./session-fixture";

export function browserBuild() {
  const s = sandbox();
  const root = join(import.meta.dir, "../..");
  const dist = join(s.root, "dist");
  return {
    dist,
    cleanup: s.cleanup,
    async prepare() {
      const [, components] = await Promise.all([
        buildUi(root, dist),
        Bun.build({
          entrypoints: [join(import.meta.dir, "browser-components.tsx")],
          tsconfig: join(root, "ui/tsconfig.json"),
          target: "browser",
        }),
      ]);
      expect(components.success).toBe(true);
      expect(components.outputs).toHaveLength(1);
      const path = join(s.root, "browser-components.js");
      await Bun.write(path, components.outputs[0]);
      return path;
    },
    launch(): Promise<Browser> {
      const executablePath =
        process.env.FORGE_BROWSER_EXECUTABLE ??
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
      accessSync(executablePath, constants.X_OK);
      return chromium.launch({
        executablePath,
        env: { ...s.env, XDG_CONFIG_HOME: join(s.home, "xdg"), XDG_CACHE_HOME: join(s.home, "cache") },
        args: ["--no-proxy-server"],
      });
    },
  };
}

const usage = (at: number, input: number, output: number) =>
  tokenCount(at, tokens(input, input > 0 ? 20 : 0, 0, output, 0));

export const childRecords = [
  turn(1, "first", "task_started"),
  row(2, "turn_context", { turn_id: "first", model: "browser-model", effort: "high" }),
  message(3, "user", "Child question fixture"),
  message(4, "assistant", markdown),
  toolCall(5, "failed", JSON.stringify({ command: "build-fixture", API_TOKEN: toolSecret })),
  toolOutput(
    6,
    "failed",
    "Failed output fixture API_TOKEN=" + outputSecret + "\n" + "long\n".repeat(3000),
    true,
  ),
  toolCall(7, "success", '{"command":"check-fixture"}'),
  toolOutput(8, "success", "Successful fixture output"),
  row(9, "response_item", { type: "reasoning", encrypted_content: cipherSecret }),
  turn(10, "first", "task_complete"),
  turn(11, "second", "task_started"),
  message(12, "user", "Second turn question"),
  message(13, "assistant", "Second turn answer"),
  usage(14, 240, 60),
  turn(15, "second", "turn_aborted"),
  ...Array.from({ length: 32 }, (_, i) => [
    message(16 + i * 2, "assistant", "Nonmatching separator " + i),
    message(17 + i * 2, "assistant", "Needle hit " + String(i).padStart(2, "0")),
  ]).flat(),
];

function reservePort(): number {
  const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = socket.port!;
  socket.stop(true);
  return port;
}

/** Start the built service over disjoint disposable workbenches and a disposable Codex root. */
export function browserFixture(dist: string, { localGit = false } = {}) {
  const f = sessionFixture();
  const alpha = f.workspace("alpha");
  const bravo = f.workspace("bravo");
  const ledger = alpha.ledger!;
  taskWithSession(ledger, primaryTask, { session: mainSession });
  taskWithSession(ledger, "other-task", { session: "alpha-outside" });
  taskWithSession(bravo.ledger!, primaryTask, { session: "bravo-main" });
  taskWithSession(ledger, archiveTask, { status: "CLOSED", end: 90 });
  f.rollout(mainSession, [
    turn(1, "main", "task_started"),
    message(2, "assistant", "Main transcript fixture"),
    usage(4, 80, 20),
    turn(6, "main", "task_complete"),
  ]);
  const child = f.rollout(childSession, childRecords, { parent: mainSession, role: "implementer" });
  f.rollout(unknownSession, [message(4, "assistant", "Unknown usage fixture")], {
    parent: mainSession,
    role: "explorer",
  });
  const outside = f.rollout("alpha-outside", [message(2, "assistant", "Outside task fixture")]);
  f.rollout("bravo-main", [message(2, "assistant", "Bravo transcript fixture"), usage(3, 0, 0)]);
  f.summary(alpha.path, archiveTask, {
    schema_version: 1,
    task_id: archiveTask,
    status: "CLOSED",
    sessions: [
      {
        session_id: missingSession,
        role: "main",
        model: "historic-model",
        effort: "low",
        started_at: timestamp(1),
        ended_at: timestamp(6),
        tool_calls: 3,
        usage: { uncached_input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      },
    ],
  });

  const artifact = (scope: "specs" | "runs", path: string) =>
    join(alpha.path, ".workbench", scope, primaryTask, path);
  const removed = artifact("specs", "missing.txt");
  const large = "Large file fixture\n" + "padding line\n".repeat(24000) + "BEYOND_PREVIEW_FIXTURE";
  for (const [path, content] of [
    ["zeta/shared.txt", "Zeta spec fixture"],
    ["z.txt", "Z spec fixture"],
    ["alpha/zeta/shared.txt", "Nested Zeta spec fixture"],
    ["alpha/middle/shared.txt", "Nested Alpha spec fixture"],
    ["alpha/a.txt", "A nested spec fixture"],
    ["alpha/b.txt", "B nested spec fixture"],
    ["a.txt", "Plain file fixture"],
    ["guide.md", markdown],
    ["guide.markdown", markdown],
    ["large.txt", large],
    ["missing.txt", "Before deletion fixture"],
    ["binary.bin", Uint8Array.of(0, 255, 218)],
  ] as const)
    writeFixtureFile(artifact("specs", path), content);
  writeFixtureFile(artifact("runs", "zeta/shared.txt"), "Zeta run fixture");
  writeFixtureFile(artifact("runs", "alpha/middle/shared.txt"), "Nested Alpha run fixture");
  writeFixtureFile(artifact("runs", "a.txt"), "A run fixture");
  f.registry();

  const origin = "http://127.0.0.1:" + reservePort();
  const env: Record<string, string> = {
    ...f.env,
    CODEX_HOME: f.codexHome,
    FORGE_CODEX_SESSIONS_DIR: f.sessions,
  };
  // Only gate tests need real Git. Preserve the sentinel for the other browser fixtures.
  if (localGit) env.PATH = env.PATH.split(delimiter).slice(1).join(delimiter);
  let service: ReturnType<typeof serviceProcess> | undefined;
  async function start() {
    service = serviceProcess([process.execPath, join(dist, "ui-server.js"), "--port", new URL(origin).port], {
      cwd: f.root,
      env,
    });
    const { child } = service;
    try {
      const deadline = performance.now() + 5000;
      while (child.exitCode === null && performance.now() < deadline) {
        const health = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(350), proxy: "" })
          .then((response) => response.json())
          .catch(() => null);
        if (health?.pid === child.pid) return;
        await Bun.sleep(30);
      }
      throw new Error("Isolated browser UI service did not start, status " + child.exitCode);
    } catch (error) {
      await stop();
      throw error;
    }
  }
  async function stop() {
    await service?.stop();
    service = undefined;
  }
  return {
    start,
    stop,
    origin,
    child,
    outside,
    removed,
    alpha,
    bravo,
    env: f.env,
    entries: f.entries,
    registry: f.registry,
    workspace: f.workspace,
    sessions: f.sessions,
    async close() {
      await stop();
      await f.close();
    },
  };
}

/** Track paths, status, and exceptions without recording transcript or artifact payloads. */
export function observeBrowser(page: Page) {
  const paths: URL[] = [];
  const responses: { path: string; status: number }[] = [];
  const errors: string[] = [];
  const methods = new Set<string>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    paths.push(url);
    if (url.pathname.startsWith("/api/")) methods.add(request.method());
  });
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/")) responses.push({ path: pathname, status: response.status() });
  });
  page.on("pageerror", (error) => errors.push(error.name));
  return {
    paths,
    responses,
    errors,
    methods,
    transcripts: () => paths.filter((url) => url.pathname.endsWith("/transcript")),
  };
}

export async function requestAfter<T>(
  page: Page,
  path: string,
  action: () => Promise<T>,
  query?: (params: URLSearchParams) => boolean,
): Promise<Request> {
  const pending = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === path && (query?.(url.searchParams) ?? true);
  });
  const [request] = await Promise.all([pending, action()]);
  return request;
}

export const taskHref = (instance: string, task = primaryTask) => "/w/" + instance + "/tasks/" + task;
export const sessionUrl = (id: string, instance = "alpha", task = primaryTask) =>
  "/api/instances/" + instance + "/tasks/" + task + "/sessions/" + id + "/transcript";
