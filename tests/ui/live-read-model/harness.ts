import { randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { stringify } from "yaml";
import { Ledger } from "../../../src/ledger/store";
import type { Registry } from "../../../src/instance-registry/registry";
import { serviceProcess } from "../service-process";
import { developerGit } from "../../helpers/git-tool";
import { hostTime } from "./timing";

export type Lease = {
  root: string;
  token: string;
  sha: string;
  env: Record<string, string>;
  artifacts?: Record<string, string>;
};
export type Json = Record<string, unknown>;
export type Freshness = { stale: boolean; refreshing: boolean; refreshed_at: string | null };
export type Exchange = { status: number; binding: string | null; body: Json; ms: number };
export const primary = "/api/instances/alpha";
export const task = primary + "/tasks/shared-task";
export const paths = [
  "/api/home",
  primary + "/workspace",
  primary + "/blueprint",
  primary + "/archived",
  task + "/workflow",
];
const time = "2026-01-01T00:00:00.000Z";

export function file(path: string, body: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}
export function json(path: string, value: unknown) {
  file(path, JSON.stringify(value));
}
export function read<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8"));
}
export class AssertionFailure extends Error {}
export class Checks {
  passed: string[] = [];
  failed: string[] = [];
  exceptions: string[] = [];
  observations: Record<string, unknown> = {};
  incomplete: string[] = [];
  assert(label: string, condition: unknown): asserts condition {
    if (!condition) {
      this.failed.push(label);
      throw new AssertionFailure(label);
    }
    this.passed.push(label);
  }
  async case(label: string, operation: () => Promise<void>) {
    try {
      await operation();
    } catch (error) {
      if (!(error instanceof AssertionFailure)) this.exceptions.push(label);
    }
  }
}

export async function until<T>(
  read: () => Promise<T>,
  condition: (value: T) => unknown,
  ms = 20_000,
): Promise<T> {
  const deadline = performance.now() + ms;
  do {
    const value = await read();
    if (condition(value)) return value;
    await Bun.sleep(40);
  } while (performance.now() < deadline);
  throw new Error("bounded convergence timeout");
}
export function run(argv: string[], cwd: string, env: Record<string, string>) {
  const p = Bun.spawnSync(argv, { cwd, env, timeout: 60_000 });
  return { code: p.exitCode, stdout: p.stdout.toString(), stderr: p.stderr.toString() };
}

export function fixture(lease: Lease, name: string) {
  const root = join(lease.root, name + "-" + randomUUID());
  mkdirSync(root);
  const registryPath = join(root, "registry.json");
  const env = {
    ...lease.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "xdg"),
    CODEX_HOME: join(root, "codex"),
    FORGE_UI_REGISTRY: registryPath,
  };
  for (const dir of [env.HOME, env.XDG_CONFIG_HOME, env.CODEX_HOME]) mkdirSync(dir);
  const entries: Registry["instances"] = [];
  function register(id: string, path = join(root, id)) {
    entries.push({ id, name: id, root: path, registered_at: time, last_seen_at: time });
    return path;
  }
  function registry() {
    json(registryPath + ".next", {
      schema_version: 1,
      service: { host: "127.0.0.1", port: 4318, kit_root: null, kit_version: null },
      instances: entries,
    } satisfies Registry);
    renameSync(registryPath + ".next", registryPath);
  }
  function workspace(id: string, total = 0, shared = true) {
    const path = join(root, id);
    if (!entries.some((entry) => entry.id === id)) register(id, path);
    file(
      join(path, ".workbench/workbench.yaml"),
      stringify({ name: id, repos: [], ledger: { enabled: true } }),
    );
    for (const name of ["models.toml", "ship-policy.yaml"])
      cpSync(join(import.meta.dir, "../../../templates", name), join(path, ".workbench", name));
    json(join(path, ".workbench/kit-lock.json"), { kit_version: "0.13.32", managed_files: {} });
    const ledger = new Ledger(path);
    try {
      if (shared)
        ledger.openTask({
          task_id: "shared-task",
          title: id + " fixture",
          session_id: "fixture-session-" + id,
          endpoint: "local",
          depth: "targeted",
        });
      for (let i = 0; i < total; i++) {
        const task_id = "archive-" + String(i).padStart(4, "0");
        ledger.openTask({ task_id, title: "Duplicate title", endpoint: "local", depth: "targeted" });
        if (i % 3 === 0)
          ledger.closeTask({ task_id, archive: false, forceIncomplete: true, forceReason: "Fixture close" });
        else if (i % 3 === 1) ledger.cancelTask({ task_id, reason: "Fixture cancellation" });
        else ledger.abandonTask({ task_id, reason: "Fixture abandonment" });
      }
      return { path, dbPath: ledger.dbPath };
    } finally {
      ledger.closeDb();
    }
  }

  function attach(path: string) {
    const ledger = new Ledger(path);
    const git = (dir: string, ...args: string[]) => {
      const result = run([developerGit || "/usr/bin/git", "-C", dir, ...args], root, env);
      if (result.code !== 0) throw new Error("fixture git failed");
      return result.stdout.trim();
    };
    try {
      file(
        join(path, ".workbench/workbench.yaml"),
        stringify({ name: "alpha", repos: ["app", "api"], ledger: { enabled: true } }),
      );
      for (const repo of ["app", "api"]) {
        const dir = join(path, repo);
        mkdirSync(dir);
        git(dir, "init", "-b", "fixture");
        git(dir, "config", "user.name", "Fixture");
        git(dir, "config", "user.email", "fixture@example.invalid");
        file(join(dir, "file.txt"), "Base\n");
        git(dir, "add", "--", "file.txt");
        git(dir, "commit", "-m", "Base");
        const base = git(dir, "rev-parse", "HEAD");
        file(join(dir, "file.txt"), "Candidate\n");
        git(dir, "add", "--", "file.txt");
        git(dir, "commit", "-m", "Candidate");
        ledger.attachRepo({
          task_id: "shared-task",
          repo,
          branch: "fixture",
          base_sha: base,
          head_sha: git(dir, "rev-parse", "HEAD"),
          worktree: dir,
        });
      }
      file(
        join(path, ".workbench/specs/shared-task/scope.md"),
        "Fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      ledger.freezeSpec({ task_id: "shared-task", locked_test_globs: ["file.txt"] });
    } finally {
      ledger.closeDb();
    }
  }

  const gate = join(root, "gate");
  const entered = join(root, "entered");
  const released = join(root, "released");
  // A private wrapper delays real Git only once armed. Actual Git runs after the
  // release; the external marker proves a materialization reached the process boundary.
  const bin = join(root, "bin");
  file(
    join(bin, "git"),
    `#!/bin/sh
if [ -f "$FORGE_TEST_GATE" ]; then
  printf '%s %s\\n' "$PPID" "$$" >> "$FORGE_TEST_ENTERED.owners"
  printf '%s\\n' "$PPID" >> "$FORGE_TEST_ENTERED"
  while [ ! -f "$FORGE_TEST_RELEASED" ]; do /bin/sleep 0.02; done
fi
exec "${developerGit || "/usr/bin/git"}" "$@"
`,
  );
  // No command output or raw paths are copied to evidence.
  chmodSync(join(bin, "git"), 0o700);
  Object.assign(env, {
    PATH: bin + ":" + lease.env.PATH,
    FORGE_TEST_GATE: gate,
    FORGE_TEST_ENTERED: entered,
    FORGE_TEST_RELEASED: released,
  });

  function writer(path: string, task_id: string) {
    const before = hostTime();
    const result = run([process.execPath, join(import.meta.dir, "writer.ts"), path, task_id], root, env);
    return { ...result, before, after: hostTime() };
  }
  let service: ReturnType<typeof serviceProcess> | undefined;
  let port = 0;
  const observation = join(root, "service-observation.jsonl");
  let clockBounds: { before: number; after: number } | undefined;
  async function start(extra: string[] = [], observe = false) {
    registry();
    const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    port = socket.port!;
    socket.stop(true);
    const before = hostTime();
    service = serviceProcess(
      [
        process.execPath,
        ...(observe ? ["--preload", join(import.meta.dir, "service-observation-preload.ts")] : []),
        "dist/ui-server.js",
        "--port",
        String(port),
        ...extra,
      ],
      {
        cwd: lease.root,
        env: observe ? { ...env, FORGE_LIVE_OBSERVATION: observation } : env,
      },
    );
    const start = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(service.child.pid)]);
    if (start.exitCode !== 0 || !start.stdout.toString().trim())
      throw new Error("service identity unavailable");
    json(join(root, "process.json"), {
      pid: service.child.pid,
      port,
      started: start.stdout.toString().trim(),
    });
    await until(
      async () => {
        try {
          return (await exchange("/api/health")).body.pid;
        } catch {
          return null;
        }
      },
      (pid) => pid === service!.child.pid,
      10_000,
    );
    if (observe) clockBounds = { before, after: hostTime() };
  }
  async function exchange(path: string, init?: RequestInit): Promise<Exchange> {
    const begin = performance.now();
    const res = await fetch("http://127.0.0.1:" + port + path, {
      ...init,
      proxy: "",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let body: Json;
    try {
      body = JSON.parse(text);
    } catch {
      body = { byte_length: text.length };
    }
    return {
      status: res.status,
      binding: res.headers.get("x-forge-binding"),
      body,
      ms: performance.now() - begin,
    };
  }
  // The private wrapper is a live child of a detached worker. Confirm the
  // full parent chain and its separate group before signaling that worker.
  function failRefresh(c: Checks) {
    const details: Record<string, unknown> = { step: "private marker" };
    c.observations.failureInjection = details;
    const pid = Number(readFileSync(entered, "utf8").trim().split("\n").at(-1));
    const owner = readFileSync(entered + ".owners", "utf8")
      .trim()
      .split("\n")
      .at(-1)!
      .split(" ")
      .map(Number);
    const [parent, wrapper] = owner;
    if (
      !service ||
      service.child.exitCode !== null ||
      ![pid, wrapper].every((value) => Number.isSafeInteger(value) && value > 1) ||
      parent !== pid ||
      pid === service.child.pid ||
      wrapper === pid ||
      wrapper === service.child.pid
    )
      throw new Error("refresh marker ownership could not be established");
    details.step = "inspect process ancestry";
    const inspect = Bun.spawnSync([
      "/bin/ps",
      "-o",
      "pid=,ppid=,pgid=,stat=",
      "-p",
      [service.child.pid, pid, wrapper].join(","),
    ]);
    const processes = new Map(
      inspect.stdout
        .toString()
        .trim()
        .split("\n")
        .map((line) => {
          const [id, ppid, pgid, stat] = line.trim().split(/\s+/);
          return [
            Number(id),
            { parent: Number(ppid), group: Number(pgid), live: !!stat && !stat.startsWith("Z") },
          ];
        }),
    );
    const server = processes.get(service.child.pid);
    const worker = processes.get(pid);
    const git = processes.get(wrapper);
    Object.assign(details, {
      serviceGroup: server?.live && server.group === service.child.pid,
      directWorker: worker?.live && worker.parent === service.child.pid,
      independentWorkerGroup: worker?.group === pid,
      wrapperChild: git?.live && git.parent === pid && git.group === pid,
    });
    if (
      inspect.exitCode !== 0 ||
      !details.serviceGroup ||
      !details.directWorker ||
      !details.independentWorkerGroup ||
      !details.wrapperChild
    )
      throw new Error("refresh process ownership could not be established");
    details.step = "signal verified worker";
    process.kill(pid, "SIGKILL");
    details.step = "worker signaled";
  }
  async function stop() {
    file(released, "");
    if (service) {
      const [code] = await service.stop();
      service = undefined;
      const socket = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
      socket.stop(true);
      json(join(root, "process-exit.json"), { code, portReleased: true });
    }
  }
  return {
    root,
    registryPath,
    env,
    entries,
    register,
    registry,
    workspace,
    attach,
    writer,
    failRefresh,
    start,
    stop,
    exchange,
    gate,
    entered,
    released,
    observation,
    get clockBounds() {
      return clockBounds;
    },
    get origin() {
      return "http://127.0.0.1:" + port;
    },
  };
}
export type Fixture = ReturnType<typeof fixture>;
export function freshness(result: Exchange): Freshness | undefined {
  const body = result.body;
  if (Array.isArray(body.instances)) return body.instances.find((value) => value.id === "alpha")?.freshness;
  return body.freshness as Freshness | undefined;
}
export function fresh(result: Exchange): boolean {
  const f = freshness(result);
  return (
    result.status === 200 &&
    f?.stale === false &&
    f.refreshing === false &&
    typeof f.refreshed_at === "string" &&
    Number.isFinite(Date.parse(f.refreshed_at))
  );
}
export async function ready(f: Fixture, path: string) {
  return until(() => f.exchange(path), fresh);
}
export function armed(f: Fixture) {
  return existsSync(f.entered);
}
export type Frame = {
  event: string;
  id: string;
  at: number;
  wireAt: number;
  comment: string;
  resource?: string;
  taskId?: string;
};
export async function subscribe(f: Fixture, query = "", lastId?: string) {
  const controller = new AbortController();
  const response = await fetch(f.origin + "/api/events" + query, {
    signal: controller.signal,
    proxy: "",
    headers: lastId ? { "Last-Event-ID": lastId } : {},
  });
  if (response.status !== 200 || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    controller.abort();
    throw new Error("SSE handshake failed");
  }
  const reader = response.body!.getReader();
  const frames: Frame[] = [];
  const decoder = new TextDecoder();
  let pending = "";
  const ended = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const wireAt = hostTime();
        pending += decoder.decode(value, { stream: true });
        const parts = pending.split("\n\n");
        pending = parts.pop()!;
        for (const part of parts) {
          const lines = part.split("\n");
          const field = (prefix: string) =>
            lines.find((s) => s.startsWith(prefix))?.slice(prefix.length) ?? "";
          const data = field("data: ") ? JSON.parse(field("data: ")) : {};
          frames.push({
            event: field("event: "),
            id: field("id: "),
            wireAt,
            at: hostTime(),
            resource: data.resource,
            taskId: data.task_id,
            comment: field(": "),
          });
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      reader.releaseLock();
    }
  })();
  return {
    frames,
    async close() {
      controller.abort();
      await ended;
    },
    next(event: string, from = 0) {
      return until(
        async () => frames.slice(from).find((frame) => frame.event === event || frame.comment === event),
        Boolean,
      );
    },
  };
}
