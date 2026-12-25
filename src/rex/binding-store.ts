import { randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, openSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../shared/fs-safe";
import { parseNativeDirective, type NativeDirective } from "./native-directive";
import { privateDataDir, readPrivateFile, withPrivateLock } from "./private-data";
import { sameProcess, type ProcessIdentity } from "./process-identity";

export interface BoundSession {
  workbench_root: string;
  session_id: string;
  block_id: string;
  name: string;
  process: ProcessIdentity;
}

export class BindingBusy extends Error {}

interface Binding extends NativeDirective {
  target: BoundSession;
  fingerprint: string;
  token: string;
  deadline: number;
  state: "prepared" | "claimed" | "completed";
}

export function sameTarget(a: BoundSession, b: BoundSession): boolean {
  return (
    a.workbench_root === b.workbench_root &&
    a.session_id === b.session_id &&
    a.block_id === b.block_id &&
    a.name === b.name &&
    sameProcess(a.process, b.process)
  );
}

export function validTarget(value: unknown): value is BoundSession {
  if (!value || typeof value !== "object") return false;
  const row = value as BoundSession;
  return (
    typeof row.workbench_root === "string" &&
    row.workbench_root.startsWith("/") &&
    typeof row.session_id === "string" &&
    /^[a-zA-Z0-9_-]{1,200}$/.test(row.session_id) &&
    typeof row.block_id === "string" &&
    /^[a-zA-Z0-9_:-]{1,200}$/.test(row.block_id) &&
    typeof row.name === "string" &&
    /^[a-zA-Z0-9_-]{1,200}$/.test(row.name) &&
    Boolean(row.process) &&
    Number.isSafeInteger(row.process.pid) &&
    row.process.pid > 1 &&
    typeof row.process.started === "string" &&
    typeof row.process.tty === "string" &&
    row.process.tty !== "??" &&
    row.process.tty !== "?"
  );
}

function readRows(path: string): Binding[] {
  const raw = readPrivateFile(path);
  if (raw === null) return [];
  const rows = JSON.parse(raw) as Binding[];
  if (!Array.isArray(rows)) throw new Error("Invalid Rex binding store");
  const tokens = new Set<string>();
  for (const row of rows) {
    const directive = parseNativeDirective(row?.line);
    if (
      !directive ||
      directive.kind !== row.kind ||
      directive.action !== row.action ||
      directive.id !== row.id ||
      !validTarget(row.target) ||
      !/^[a-f0-9]{64}$/.test(row.fingerprint) ||
      !/^[a-f0-9-]{36}$/.test(row.token) ||
      !Number.isSafeInteger(row.deadline) ||
      !["prepared", "claimed", "completed"].includes(row.state) ||
      tokens.has(row.token)
    )
      throw new Error("Invalid Rex binding record");
    tokens.add(row.token);
  }
  return rows;
}

function withBindings<T>(create: boolean, absent: () => T, op: (rows: Binding[], save: () => void) => T): T {
  const dir = privateDataDir(create);
  if (!dir) return absent();
  const path = join(dir, "approval-bindings.json");
  return withPrivateLock(join(dir, "approval-bindings.lock"), () => {
    const rows = readRows(path);
    const save = () => {
      atomicWriteFile(path, JSON.stringify(rows) + "\n", { mode: 0o600, fsync: true });
      const fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    };
    return op(rows, save);
  });
}

function missingBindingStore(): never {
  throw new Error("Native approval binding store is unavailable");
}

function related(row: Binding, session: string, block: string): boolean {
  return row.target.session_id === session || row.target.block_id === block;
}

/** Store a single outstanding native submission; prior uncertain sends retain their tombstones. */
export function prepareBinding(
  target: BoundSession,
  directive: NativeDirective,
  fingerprint: string,
): Binding {
  return withBindings(true, missingBindingStore, (rows, save) => {
    if (
      rows.some(
        (row) =>
          row.state !== "completed" &&
          (row.target.session_id === target.session_id ||
            (row.target.block_id === target.block_id && row.line === directive.line)),
      )
    ) {
      throw new BindingBusy("Native approval busy; inspect the ledger and terminal before retrying");
    }
    const row: Binding = {
      ...directive,
      target,
      fingerprint,
      token: randomUUID(),
      deadline: Date.now() + 60_000,
      state: "prepared",
    };
    rows.push(row);
    save();
    return row;
  });
}

/** Remove only the exact preparation whose caller knows write was never attempted. */
export function cancelBinding(target: BoundSession, token: string): void {
  withBindings(false, missingBindingStore, (rows, save) => {
    const index = rows.findIndex((row) => row.token === token && sameTarget(row.target, target));
    if (index < 0 || rows[index].state !== "prepared") throw new Error("Native submission is unavailable");
    rows.splice(index, 1);
    save();
  });
}

const uncertain =
  "Native approval refused; inspect the ledger and terminal for pending input. Use an existing manual approval alias if needed.";

/** Persist a one-use claim before allowing the domain hook to process a bound prompt. */
export function claimBinding(
  line: string,
  root: string,
  session: string,
  block: string,
  processIdentity: () => ProcessIdentity | null,
): Binding | null {
  return withBindings(
    false,
    () => null,
    (rows, save) => {
      const matches = rows.filter((row) => row.line === line && related(row, session, block));
      if (!matches.length) return null;
      const pending = matches.filter((row) => row.state !== "completed");
      if (pending.length !== 1) throw new Error(uncertain);
      const row = pending[0];
      const actual = processIdentity();
      if (
        row.state !== "prepared" ||
        !actual ||
        row.target.workbench_root !== root ||
        row.target.session_id !== session ||
        row.target.block_id !== block ||
        !sameProcess(row.target.process, actual)
      )
        throw new Error(uncertain);
      if (row.deadline <= Date.now()) {
        row.state = "completed";
        save();
        throw new Error(uncertain);
      }
      row.state = "claimed";
      save();
      return row;
    },
  );
}

/** Mark the synchronous hook as returned. Claimed records survive a crash as uncertain. */
export function completeBinding(token: string): void {
  withBindings(false, missingBindingStore, (rows, save) => {
    const row = rows.find((item) => item.token === token);
    if (!row || row.state !== "claimed") throw new Error(uncertain);
    row.state = "completed";
    save();
  });
}
