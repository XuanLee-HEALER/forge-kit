import { Database, type SQLQueryBindings } from "bun:sqlite";
import { expect, spyOn } from "bun:test";
import { join } from "node:path";
import * as hashing from "../../src/shared/hash";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { developerGit } from "../helpers/git-tool";
import { type httpFixture, instancePath, taskPath } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

export const cacheTask = "shared-task";
export const cacheOverview = (id = "gates") => instancePath(id) + "/overview";
export const cacheDetail = (task = cacheTask, id = "gates") => taskPath(id, task);
export const scopeDoc = (root: string, task = cacheTask) => join(root, ".workbench/specs", task, "scope.md");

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

/** Observe synchronous launch at the Bun process boundary while executing the actual Git subprocess. */
export function gitProbe(intercept?: (argv: string[]) => void) {
  let commands: string[][] = [];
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
  return {
    reset() {
      commands = [];
    },
    get commands() {
      return commands;
    },
    restore: () => probe.mockRestore(),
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
) {
  probe.reset();
  const since = Date.now();
  const started = performance.now();
  const body = await f.json<T>(server, path);
  const ms = performance.now() - started;
  if ("doctor" in body) {
    const time = Date.parse(body.doctor.checked_at);
    if (previousCheck !== undefined) expect(body.doctor.checked_at).toBe(previousCheck);
    else {
      expect(time).toBeGreaterThanOrEqual(since);
      expect(time).toBeLessThanOrEqual(Date.now());
    }
  }
  return { body, ms: Number(ms.toFixed(2)), git: probe.commands.slice() };
}

/** Probe the public GET transaction boundary and repeated frozen work without replacing any result. */
export function readProbe() {
  const sql: string[] = [];
  const original = Database.prototype.query;
  const query = spyOn(Database.prototype, "query").mockImplementation(function <
    T,
    P extends SQLQueryBindings | SQLQueryBindings[],
  >(this: Database, text: string) {
    if (this.inTransaction) sql.push(text);
    return (original<T, P>).call(this, text);
  });
  const documentChecks = spyOn(hashing, "sha256File");
  return {
    sql,
    documentChecks,
    restore() {
      query.mockRestore();
      documentChecks.mockRestore();
    },
  };
}
