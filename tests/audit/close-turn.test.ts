import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { observedCloseInterval } from "../../src/audit/rollout/close-turn";
import { sandbox } from "../helpers/sandbox";

test("closing turns require a unique pending literal close in the recorded workbench", () => {
  const s = sandbox();
  try {
    s.privateFile(".workbench/workbench.yaml", "");
    const cwd = realpathSync(s.work);
    const ts = new Date(1000).toISOString();
    const close = {
      taskId: "current",
      sessionId: "main",
      closedAt: ts,
      tipHash: "tip",
      workbenchRoot: cwd,
      lifecycleStart: 0,
    };
    const open = { id: "turn", start: ts, index: 0 };
    const match = (cmd: string, wrapper = false, pending = false, directory = cwd) => {
      const call = (call_id: string, name: string, input: string) => ({
        type: "response_item",
        ts,
        ordinal: null,
        payload: { type: name === "exec" ? "custom_tool_call" : "function_call", call_id, name, input },
      });
      return observedCloseInterval(
        [
          { type: "turn_context", ts, ordinal: null, payload: { cwd: directory } },
          ...(pending ? [call("other", "exec_command", JSON.stringify({ cmd: "ls" }))] : []),
          wrapper ? call("close", "exec", cmd) : call("close", "exec_command", JSON.stringify({ cmd })),
        ],
        open,
        1000,
        close,
      );
    };
    const pipe = "forge ledger close current --summary 'done' | head -c 490";
    expect(match(pipe)).toEqual([1000, 1000]);
    expect(match(pipe + "; git switch main; forge ledger prune --heavy-runs; ls $DIR")).toEqual([1000, 1000]);
    expect(match("await run(`" + pipe + ' && ls ${load("d")}/x`, 520)', true)).toEqual([1000, 1000]);
    for (const cmd of [
      "echo input | " + pipe,
      "forge ledger close other",
      "forge ledger close $TASK",
      "forge ledger close current --summary $MSG",
      "alias forge=other; " + pipe,
      "FORGE_WORKBENCH_ROOT=/tmp " + pipe,
      pipe + "; forge ledger close other",
    ])
      expect(match(cmd), cmd).toBeUndefined();
    expect(match("await run(`forge ledger close current --summary ${value}`)", true)).toBeUndefined();
    expect(match(pipe, false, true)).toBeUndefined();
    expect(match(pipe, false, false, s.root)).toBeUndefined();
    expect(match("await run(`forge ledger close ${id}`)", true)).toBeUndefined();
  } finally {
    s.cleanup();
  }
});
