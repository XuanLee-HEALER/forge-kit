import { expect, spyOn } from "bun:test";
import { join } from "node:path";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { developerGit } from "../helpers/git-tool";
import { type httpFixture, instancePath, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

export const cacheTask = "shared-task";
export const cacheOverview = (id = "gates") => instancePath(id) + "/overview";
export const cacheDetail = (task = cacheTask, id = "gates") => taskPath(id, task);
export const scopeDoc = (root: string, task = cacheTask) => join(root, ".workbench/specs", task, "scope.md");

type Freshness = { stale: boolean; refreshing: boolean; refreshed_at: string | null };
export type CachePayload = Overview | TaskDetail;

/** A disposable workbench with two real repositories and exact multi-repo frozen evidence. */
export function cacheFixture(f: ReturnType<typeof httpFixture>, id = "gates") {
  const w = projectionFixture(f, id);
  const api = w.clone();
  const root = w.workspace.path;
  function seed(task: string, status: "OPEN" | "CLOSED" | "CANCELLED" = "OPEN") {
    w.open(task);
    w.attach(task, api);
    const freeze = w.freeze(task, ["*.test"]);
    w.evidence(task, freeze);
    w.evidence(task, freeze, api);
    if (status === "CLOSED")
      w.ledger.closeTask({
        task_id: task,
        archive: false,
        forceIncomplete: true,
        forceReason: "Fixture close",
      });
    if (status === "CANCELLED") w.ledger.cancelTask({ task_id: task, reason: "Fixture cancellation" });
  }
  return { ...w, api, root, seed };
}

type Observation = { type: string; value: unknown };
let activeProbe: { observations: () => Observation[] } | undefined;

/** Observe actual launches in both the test process and IPC workers. */
export function gitProbe(intercept?: (argv: string[]) => void) {
  let commands: string[][] = [];
  const root = mkdtempSync(join(tmpdir(), "forge-cache-probe-"));
  const log = join(root, "observations.jsonl");
  function observations(): Observation[] {
    if (!existsSync(log)) return [];
    const text = readFileSync(log, "utf8");
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  }
  activeProbe = { observations };
  let start = 0;
  let cursor = 0;
  let failure: unknown;
  const timer =
    intercept &&
    setInterval(() => {
      const rows = observations();
      for (const row of rows.slice(cursor)) {
        if (row.type !== "barrier") continue;
        const { key, argv } = row.value as { key: string; argv: string[] };
        try {
          intercept(argv);
        } catch (error) {
          failure = error;
        } finally {
          writeFileSync(join(root, key), "");
        }
      }
      cursor = rows.length;
    }, 5);
  const original = Bun.spawnSync;
  const probe = spyOn(Bun, "spawnSync").mockImplementation((...args) => {
    const [argv] = args;
    if (Array.isArray(argv) && argv[0] === "git") {
      commands.push(argv.slice());
      intercept?.(argv);
      return Reflect.apply(original, Bun, [
        [developerGit || "/usr/bin/git", ...argv.slice(1)],
        ...args.slice(1),
      ]);
    }
    return Reflect.apply(original, Bun, args);
  });
  const spawn = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const [argv, options] = args;
    if (Array.isArray(argv) && argv.some((arg) => arg.endsWith("/src/ui/http/server.ts"))) {
      return Reflect.apply(spawn, Bun, [
        [argv[0], "--preload", join(import.meta.dir, "projection-cache-preload.ts"), ...argv.slice(1)],
        {
          ...(options as object | undefined),
          env: {
            ...process.env,
            ...(options as { env?: NodeJS.ProcessEnv } | undefined)?.env,
            FORGE_FIXTURE_CACHE_PROBE: root,
            FORGE_FIXTURE_CACHE_BARRIER: intercept ? "1" : "0",
            FORGE_FIXTURE_GIT: developerGit,
          },
        },
      ]);
    }
    return Reflect.apply(spawn, Bun, args);
  }) as typeof Bun.spawn;
  return {
    reset() {
      commands = [];
      start = observations().length;
    },
    get commands() {
      if (failure) throw failure;
      return commands.concat(
        observations()
          .slice(start)
          .filter(({ type }) => type === "git")
          .map(({ value }) => value as string[]),
      );
    },
    restore() {
      Bun.spawn = spawn;
      probe.mockRestore();
      if (timer) clearInterval(timer);
      activeProbe = undefined;
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Compare full HTTP bodies while validating the only volatile public field separately. */
export function comparable(payload: CachePayload) {
  if (!("doctor" in payload)) return payload;
  return { ...payload, doctor: { ...payload.doctor, checked_at: "<checked_at>" } };
}

/** Read a normal HTTP response and capture only request-local timing and Git launches. */
export async function sample<T extends CachePayload>(
  f: ReturnType<typeof httpFixture>,
  server: ReturnType<typeof f.start>,
  path: string,
  probe: ReturnType<typeof gitProbe>,
  previousCheck?: string,
  afterRefresh?: string | null,
) {
  probe.reset();
  const since = Date.now();
  const started = performance.now();
  async function read() {
    const result = await f.exchange(server, path);
    expect(result.status).toBe(200);
    const body = JSON.parse(result.body) as T & { freshness: Freshness };
    expect(typeof body.freshness.stale).toBe("boolean");
    expect(typeof body.freshness.refreshing).toBe("boolean");
    expect(typeof body.freshness.refreshed_at).toBe("string");
    return body;
  }
  let body = await read();
  const first = body;
  const deadline = performance.now() + 35_000;
  while (
    body.freshness.stale ||
    (afterRefresh !== undefined && body.freshness.refreshed_at === afterRefresh)
  ) {
    expect(
      performance.now(),
      `Refresh did not converge for ${path}: ${JSON.stringify(body.freshness)}`,
    ).toBeLessThan(deadline);
    await Bun.sleep(25);
    body = await read();
  }
  expect(body.freshness.refreshing).toBe(false);
  expect(Number.isFinite(Date.parse(body.freshness.refreshed_at!))).toBe(true);
  const ms = performance.now() - started;
  if ("doctor" in body) {
    const time = Date.parse(body.doctor.checked_at);
    if (previousCheck !== undefined) expect(body.doctor.checked_at).toBe(previousCheck);
    else {
      expect(time).toBeGreaterThanOrEqual(since);
      expect(time).toBeLessThanOrEqual(Date.now());
    }
  }
  const { freshness, ...legacy } = body;
  return {
    body: legacy as unknown as T,
    freshness,
    first,
    ms: Number(ms.toFixed(2)),
    git: probe.commands.slice(),
  };
}

/** Read actual SQL and digest observations captured inside the IPC workers. */
export function readProbe() {
  const probe = activeProbe!;
  let start = probe.observations().length;
  return {
    reset() {
      start = probe.observations().length;
    },
    get sql() {
      return probe
        .observations()
        .slice(start)
        .filter(({ type }) => type === "sql")
        .map(({ value }) => value as string);
    },
    get replays() {
      return probe
        .observations()
        .slice(start)
        .filter(({ type }) => type === "replay")
        .map(({ value }) => value as string);
    },
    get documents() {
      return probe
        .observations()
        .slice(start)
        .filter(({ type }) => type === "document")
        .map(({ value }) => value as string);
    },
  };
}
