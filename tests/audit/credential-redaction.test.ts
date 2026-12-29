import { afterAll, beforeAll, expect, test } from "bun:test";
import { auditFixture, message, row } from "../helpers/audit-cli";
import { releaseCLI } from "../helpers/historical-kit";
import { withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

test(
  "R02 archive masks a credential on the line after its label and retains later diagnostics",
  () =>
    withLifecycle(candidate, ({ s }) => {
      const audit = auditFixture(s);
      const id = "multiline-audit-secret";
      // Use a diagnostic-shaped value so the summary would retain it before redaction.
      const value = "FixtureLineSecret782913";
      audit.open(id, ["--session-id", id]);
      audit.put(id, [
        row(1, "response_item", {
          type: "function_call",
          call_id: "build",
          name: "exec_command",
          arguments: JSON.stringify({ cmd: "bun run build" }),
        }),
        row(2, "response_item", {
          type: "function_call_output",
          call_id: "build",
          output:
            "Process exited with code 1\nFinal output:\nError: Before credential fixture\npassword:\nError:" +
            value +
            "\nError: After credential fixture\n",
        }),
        message(3, "assistant", "Fixture follow-up remains visible"),
      ]);
      audit.json("archive", id);
      const trace = audit.read(id, "trace.jsonl");
      expect(trace).not.toContain(value);
      for (const marker of [
        "Error: Before credential fixture",
        "Error: After credential fixture",
        "Fixture follow-up remains visible",
      ]) {
        expect(trace).toContain(marker);
      }
    }),
  30_000,
);
