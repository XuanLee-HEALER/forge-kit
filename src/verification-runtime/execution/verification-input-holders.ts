import { lstatSync } from "node:fs";
import { type LsofProbe, verificationLsof } from "./verification-lsof";

type Input = { path: string; dev: number; ino: number };
const batchSize = 128;

function matchesInput(witness: Input) {
  const stats = lstatSync(witness.path, { throwIfNoEntry: false });
  return stats?.dev === witness.dev && stats.ino === witness.ino;
}

/** Identify confirmed stdin holders among candidates, rejecting evidence if the input identity changes. */
export function inputHolders<T extends { pid: number }>(
  witness: Input,
  candidates: T[],
  probe: LsofProbe = verificationLsof,
): T[] {
  const pids = [
    ...new Set(candidates.map(({ pid }) => pid).filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
  ];
  if (!pids.length) return [];
  const holders = new Set<number>();
  const args = (pids: number[]) => ["-nP", "-a", "-p", pids.join(","), "-d", "0", "-t", "--", witness.path];
  try {
    for (let offset = 0; offset < pids.length; offset += batchSize) {
      const batch = pids.slice(offset, offset + batchSize);
      if (!matchesInput(witness)) return [];
      const result = probe(args(batch));
      if (!matchesInput(witness)) return [];
      if (!result || result.error || result.signal) continue;
      if (result.status !== 0 && (result.status !== 1 || result.stderr !== "")) continue;
      const output = new Set(result.stdout.split("\n"));
      for (const pid of batch) {
        if (!output.has(String(pid))) continue;
        if (result.status === 0) {
          holders.add(pid);
          continue;
        }
        // A disappearing PID can produce status 1 alongside real hits. Confirm each independently.
        if (!matchesInput(witness)) return [];
        const confirmed = probe(args([pid]));
        if (!matchesInput(witness)) return [];
        if (
          confirmed?.status === 0 &&
          !confirmed.error &&
          !confirmed.signal &&
          confirmed.stdout.trim() === String(pid)
        )
          holders.add(pid);
      }
    }
    return candidates.filter(({ pid }) => holders.has(pid));
  } catch {
    return [];
  }
}
