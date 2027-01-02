import { lstatSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../shared/fs-safe";
import { withBoundDirectory } from "../shared/fs-safe-directory";
import { trustedEntry } from "./automation-context";
import { safeTaskId } from "./automation-receipts";
import { readPrivateFile, withPrivateLock } from "./private-data";
import { safeBlockId } from "./session-target";

type Record = {
  task_id: string;
  relay_seq: number;
  phase: "uncertain" | "spawned" | "retryable";
  block_id: string | null;
};

/** Serialize each operation against a workbench-local journal, preserving all other sequences. */
export function withRelayOperation<T>(
  root: string,
  task: string,
  seq: number,
  callback: (prior: Record | undefined, save: (phase: Record["phase"], block: string | null) => void) => T,
): T {
  const bench = join(root, ".workbench");
  const directory = join(bench, "rex-relays");
  const verifyDirectory = () => {
    if (
      !trustedEntry(root, true) ||
      !trustedEntry(bench, true) ||
      !trustedEntry(directory, true) ||
      (lstatSync(directory).mode & 0o7777) !== 0o700
    )
      throw new Error("Unsafe Rex relay directory");
  };
  if (!trustedEntry(root, true) || !trustedEntry(bench, true)) throw new Error("Unsafe Rex relay directory");
  return withBoundDirectory(root, [".workbench", "rex-relays"], (bound) => {
    verifyDirectory();
    const file = join(directory, "operations.json");
    return withPrivateLock(
      join(directory, "operations.lock"),
      () => {
        verifyDirectory();
        let persisted = readPrivateFile(file, bound);
        const records: Record[] = persisted === null ? [] : JSON.parse(persisted);
        const keys = new Set<string>();
        if (!Array.isArray(records)) throw new Error("Invalid Rex relay journal");
        for (const row of records) {
          if (
            !row ||
            Object.keys(row).length !== 4 ||
            typeof row.task_id !== "string" ||
            !safeTaskId(row.task_id) ||
            !Number.isSafeInteger(row.relay_seq) ||
            row.relay_seq <= 0 ||
            !["uncertain", "spawned", "retryable"].includes(row.phase) ||
            (row.block_id !== null && !safeBlockId(row.block_id)) ||
            (row.phase === "spawned" && !row.block_id) ||
            (row.phase === "retryable" && row.block_id !== null)
          )
            throw new Error("Invalid Rex relay journal");
          const key = row.task_id + ":" + row.relay_seq;
          if (keys.has(key)) throw new Error("Duplicate Rex relay operation");
          keys.add(key);
        }
        const prior = records.find((row) => row.task_id === task && row.relay_seq === seq);
        return callback(prior, (phase, block_id) => {
          verifyDirectory();
          const next = { task_id: task, relay_seq: seq, phase, block_id };
          const index = records.findIndex((row) => row.task_id === task && row.relay_seq === seq);
          if (index < 0) records.push(next);
          else records[index] = next;
          // Revalidate the visible destination before publishing a new file in the pinned directory.
          if (readPrivateFile(file, bound) !== persisted)
            throw new Error("Rex relay journal changed while locked");
          const nextBytes = JSON.stringify(records) + "\n";
          atomicWriteFile(file, nextBytes, {
            mode: 0o600,
            fsync: true,
            directory: bound,
          });
          persisted = nextBytes;
        });
      },
      25000,
      bound,
    );
  });
}
