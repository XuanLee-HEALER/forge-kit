import { expect, spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import type { TaskDetail } from "../../ui/src/contracts";
import * as checkout from "../../src/ledger/readiness/readiness-checkout";
import * as readiness from "../../src/ledger/readiness/readiness";
import type { Ledger } from "../../src/ledger/store";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { type httpFixture, instancePath } from "./http-fixture";
import { gitProbe } from "./projection-cache-fixture";

export const missingSnapshot = "历史已归档（关账时尚未固化门禁快照）";
export const unavailableSnapshot = "历史已归档（关账门禁快照不可用）";

/** A CLOSED detail always carries the archive provenance. */
export type ClosedDetail = TaskDetail & { closure: NonNullable<TaskDetail["closure"]> };

export function closedFields({
  closure,
  evidence_summary,
  readiness,
  stages,
}: Pick<ClosedDetail, "closure" | "evidence_summary" | "readiness" | "stages">) {
  return { closure, evidence_summary, readiness, stages };
}

/** Append a chain-valid historic event or a malformed snapshot in the disposable ledger. */
export function historicClose(
  ledger: Ledger,
  task_id: string,
  payload: Record<string, unknown> = {},
  ts = new Date().toISOString(),
) {
  return ledger.db.transaction(() =>
    appendEventInTx(ledger.db, { task_id, ts, event_type: "TASK_CLOSED", actor: "fixture", payload }, () =>
      ledger.db.query("UPDATE tasks SET status='CLOSED', closed_at=? WHERE task_id=?").run(ts, task_id),
    ),
  )();
}

/** Observe real checkout and policy calls plus worktree and lock IO, including cache validation. */
export function closedReadProbe(root: string, repos: string[]) {
  const files: string[] = [];
  const accesses: string[] = [];
  const matches = (path: unknown): path is string =>
    typeof path === "string" &&
    (path === join(root, ".workbench/workbench.yaml") ||
      path.startsWith(join(root, ".workbench/specs") + "/") ||
      repos.some((repo) => path === join(root, repo) || path.startsWith(join(root, repo) + "/")));
  const fileProbes = (
    ["accessSync", "existsSync", "lstatSync", "openSync", "readFileSync", "readdirSync", "statSync"] as const
  ).map((name) => {
    const original = fs[name];
    return spyOn(fs, name).mockImplementation((...args: Parameters<typeof original>) => {
      if (matches(args[0])) {
        files.push(args[0]);
        const calls = new Error().stack?.split("\n").slice(2, 10).join("\n") ?? "";
        accesses.push(JSON.stringify([name, args[0], calls]));
      }
      return Reflect.apply(original, fs, args);
    });
  });
  const git = gitProbe();
  const inspect = spyOn(readiness, "inspectReadiness");
  const mount = spyOn(checkout, "readinessCheckout");
  function reset() {
    files.length = 0;
    accesses.length = 0;
    git.reset();
    inspect.mockClear();
    mount.mockClear();
  }
  function assertClosed(label: string, doctorReads: ReadonlySet<string> = new Set<string>()) {
    expect(
      {
        git: git.commands,
        files: accesses.filter((access) => !doctorReads.has(access)),
        inspect: inspect.mock.calls.length,
        checkout: mount.mock.calls.length,
      },
      label,
    ).toEqual({ git: [], files: [], inspect: 0, checkout: 0 });
  }
  return {
    reset,
    assertClosed,
    files,
    accesses,
    git,
    inspect,
    mount,
    restore() {
      for (const probe of [...fileProbes, inspect, mount]) probe.mockRestore();
      git.restore();
    },
  };
}

/** Attribute instance-wide doctor IO by comparing both request temperatures before any task exists. */
export async function emptyDoctorReads(
  f: ReturnType<typeof httpFixture>,
  instance: string,
  root: string,
  repos: string[],
) {
  f.registry();
  const server = f.start();
  const probe = closedReadProbe(root, repos);
  try {
    for (let i = 0; i < 2; i++) {
      expect(await f.json(server, instancePath(instance) + "/overview")).toMatchObject({
        active_tasks: [],
        archived_tasks: [],
      });
    }
    const reads = new Set(probe.accesses);
    expect(probe.files).toContain(join(root, ".workbench/workbench.yaml"));
    probe.assertClosed("empty instance doctor", reads);
    return reads;
  } finally {
    probe.restore();
    await server.stop(true);
  }
}
