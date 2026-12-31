import { accessSync, constants, lstatSync, readdirSync, type Stats } from "node:fs";
import { basename, join, relative } from "node:path";
import { isPrunableStatus } from "../base/prune-eligibility";
import type { LedgerReader, TaskRecord } from "../base/types";
import { MiB, runsDirectory } from "./runs-scan";

/** Measure logical bytes and collect bounded heavy-directory examples without following links. */
function measureTree(
  path: string,
  identity: Stats,
  device: number,
  failed: string[],
  sample: (path: string) => void,
  strict: boolean,
): number {
  if (identity.dev !== device) throw new Error("Cross-device entry");
  if (identity.isFile()) {
    if (strict) accessSync(path, constants.R_OK);
    if (basename(path) === ".git") sample(path);
    return identity.size;
  }
  if (identity.isSymbolicLink()) return 0;
  if (!identity.isDirectory()) throw new Error("Special file");
  if ([".git", "target", "node_modules"].includes(basename(path))) sample(path);
  let bytes = 0;
  for (const name of readdirSync(path)) {
    const child = join(path, name);
    try {
      bytes += measureTree(child, lstatSync(child), device, failed, sample, strict);
    } catch {
      failed.push(child);
    }
  }
  if (strict) {
    const current = lstatSync(path);
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.mtimeMs !== identity.mtimeMs ||
      current.ctimeMs !== identity.ctimeMs
    )
      throw new Error("Directory changed during size measurement");
  }
  return bytes;
}

/** Measure all same-device regular files, marking any incomplete scope. */
export function measureRuns(ledger: Pick<LedgerReader, "workbenchRoot" | "getTask">, strict = false) {
  const dir = runsDirectory(ledger.workbenchRoot);
  if (!dir) return { total: 0, failed: [], terminal: [], open: [], samples: [], tasks: [] };
  const identity = lstatSync(dir);
  const device = identity.dev;
  let total = 0;
  const terminal: { task: string; bytes: number }[] = [];
  const open: typeof terminal = [];
  const tasks: { task_id: string; bytes: number; status: TaskRecord["status"] | null }[] = [];
  const samples: string[] = [];
  const sample = (path: string) => {
    if (samples.length < 5) samples.push(JSON.stringify(relative(dir, path)));
  };
  const failed: string[] = [];
  for (const task of readdirSync(dir)) {
    const path = join(dir, task);
    try {
      const stat = lstatSync(path);
      const bytes = measureTree(path, stat, device, failed, sample, strict);
      total += bytes;
      if (stat.isDirectory()) {
        const status = ledger.getTask(task)?.status;
        tasks.push({ task_id: task, bytes, status: status ?? null });
        if (isPrunableStatus(status)) terminal.push({ task, bytes });
        if (status === "OPEN") open.push({ task, bytes });
      }
    } catch {
      failed.push(path);
    }
  }
  if (strict) {
    const current = lstatSync(dir);
    if (
      !current.isDirectory() ||
      current.dev !== identity.dev ||
      current.ino !== identity.ino ||
      current.mtimeMs !== identity.mtimeMs ||
      current.ctimeMs !== identity.ctimeMs
    )
      throw new Error("Runs changed during size measurement");
  }
  return { total, failed, terminal, open, samples, tasks };
}

/** Report legacy doctor size warnings without changing doctor status. */
export function runsWarning(ledger: Pick<LedgerReader, "workbenchRoot" | "getTask">, warnTotalMb = 1024) {
  try {
    return measuredRunsWarning(measureRuns(ledger), warnTotalMb);
  } catch {
    return "Cannot measure .workbench/runs safely";
  }
}

/** Derive the existing warning from a previously measured scope. */
export function measuredRunsWarning(
  { total, failed, terminal, open, samples }: ReturnType<typeof measureRuns>,
  warnTotalMb = 1024,
) {
  if (total > warnTotalMb * MiB) {
    const top = (tasks: typeof terminal) =>
      tasks
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, 5)
        .map(({ task, bytes }) => task + " (" + bytes + " bytes)")
        .join(", ") || "none";
    const threshold = warnTotalMb === 1024 ? "1 GiB" : `${warnTotalMb} MiB`;
    return `.workbench/runs exceeds ${threshold} (${total} bytes). Largest terminal tasks (CLOSED, CANCELLED, ABANDONED): ${top(terminal)}. Preview: forge ledger prune --heavy-runs. Largest OPEN tasks: ${top(open)}. Heavy directory examples: ${samples.join(", ") || "none"}.`;
  }
  if (failed.length) return "Incomplete .workbench/runs size scan";
}
