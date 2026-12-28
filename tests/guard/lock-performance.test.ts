import { Database } from "bun:sqlite";
import { join } from "node:path";
import { expect, spyOn, test } from "bun:test";
import { checkSpecAndTestLocks } from "../../src/guard/spec-lock";
import { loadWorkbenchConfig } from "../../src/workbench/config";
import { sandbox } from "../helpers/sandbox";
import { lockedPath, lockTask, prepareLockLoad, runsPath, shellInput } from "./lock-load-fixture";

test("G4 real 50-freeze 300-file ledger keeps both lock checks below the latency target", () => {
  const s = sandbox();
  try {
    expect(prepareLockLoad(s)).toEqual({ rounds: 50, files: 300 });
    const cfg = loadWorkbenchConfig(s.work);
    let latest: string;
    {
      using db = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"), { readonly: true });
      latest = db
        .query<{ payload_json: string }, [string]>(
          "SELECT payload_json FROM events WHERE task_id=? AND event_type='SPEC_FROZEN' ORDER BY seq DESC LIMIT 1",
        )
        .get(lockTask)!.payload_json;
    }
    for (const [path, denied] of [
      [runsPath, false],
      [lockedPath, true],
    ] as const) {
      const input = shellInput(s, "printf changed > " + path);
      const check = () => checkSpecAndTestLocks(s.work, input, cfg);
      const assertResult = (result: string | null) => {
        if (denied) expect(result).toContain(lockTask);
        else expect(result).toBeNull();
      };
      // Observe actual decoding of complete frozen payloads, excluding projection metadata
      // and without a timing assertion standing in for the short circuit.
      const originalParse = JSON.parse;
      const frozenReads: string[] = [];
      const parseProbe = spyOn(JSON, "parse").mockImplementation((value, reviver) => {
        if (typeof value === "string" && value.includes('"locked_test_files"') && value.includes('"hashes"'))
          frozenReads.push(value);
        return originalParse(value, reviver);
      });
      try {
        assertResult(check());
      } finally {
        parseProbe.mockRestore();
      }
      expect(frozenReads.length).toBe(denied ? 1 : 0);
      if (denied) expect(frozenReads[0] === latest).toBe(true);
      for (let i = 0; i < 3; i++) assertResult(check());
      const samples = [];
      for (let i = 0; i < 12; i++) {
        const start = performance.now();
        const result = check();
        samples.push(performance.now() - start);
        assertResult(result);
      }
      const sorted = [...samples].sort((a, b) => a - b);
      const median = (sorted[5] + sorted[6]) / 2;
      console.log(
        JSON.stringify({
          path: denied ? "protected" : "runs",
          samples,
          min: sorted[0],
          median,
          max: sorted[11],
          unit: "ms",
        }),
      );
      expect(median).toBeLessThan(20);
      expect(sorted[11]).toBeLessThan(50);
    }
  } finally {
    s.cleanup();
  }
}, 120_000);
