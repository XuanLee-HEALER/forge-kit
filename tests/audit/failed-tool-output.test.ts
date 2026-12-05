import { expect, test } from "bun:test";
import { row, timestamp, withAudit } from "../helpers/audit-cli";

test(
  "review regression: close retains a long tool log failure and filters ordinary file bodies",
  () =>
    withAudit((f) => {
      const id = "review-tool-outputs";
      f.open(id, ["--session-id", id]);
      const rawFailure = [
        "Chunk ID: fixture-test",
        "Wall time: 0.152 seconds",
        "Process exited with code 1",
        "Warning: truncated output (original char count: 77910)",
        "Total output lines: 2020",
        "",
        "bun test v1.4.4",
        "FAIL: ran contract checks and received an invalid status",
        "Error: test result expected ready",
      ].join("\n");
      const document = (marker: string) =>
        [
          "# Fixture operator notes",
          "",
          "These are copied notes for an imaginary project.",
          "Error: " + marker,
          "Keep this document in the example folder.",
        ].join("\n");
      const command = ["apply", "--days", "0"];
      const actual = f.s.run([f.s.forge, ...command]);
      expect(actual.code).not.toBe(0);
      expect(actual.err + actual.out).toMatch(/--days must be a positive integer/);
      const tap = [
        "TAP version 13",
        "# Subtest: formatting",
        "ok 1 - formatting",
        "# setup ready",
        "# Subtest: arithmetic",
        "not ok 2 - arithmetic",
        "1..2",
        "# fail 1",
      ];
      const inputs = [
        {
          name: "exec_command",
          args: { cmd: "bun run print-notes" },
          output: document("PACKAGE_SCRIPT_BODY_MARKER"),
        },
        { name: "read_file", args: { path: "notes.md" }, output: document("FILE_VIEWER_BODY_MARKER") },
        { name: "exec_command", args: { cmd: "bun test" }, output: rawFailure },
        {
          name: "exec_command",
          args: { cmd: "forge " + command.join(" ") },
          output: { exit_code: actual.code, stdout: actual.out, stderr: actual.err },
        },
        {
          name: "exec_command",
          args: { cmd: "node --test arithmetic.test.js" },
          output: { exit_code: 1, stdout: tap.join("\n") },
        },
      ];
      f.put(
        id,
        inputs.flatMap(({ name, args, output }, index) => [
          row(index * 2 + 1, "response_item", {
            type: "function_call",
            call_id: "fixture-" + index,
            name,
            arguments: JSON.stringify(args),
          }),
          row(index * 2 + 2, "response_item", {
            type: "function_call_output",
            call_id: "fixture-" + index,
            output,
          }),
        ]),
      );

      expect(f.json("close", id).task.status).toBe("CLOSED");
      const trace = f.read(id, "trace.jsonl");
      expect(trace).not.toContain("PACKAGE_SCRIPT_BODY_MARKER");
      expect(trace).not.toContain("FILE_VIEWER_BODY_MARKER");
      expect(trace).not.toContain("Keep this document in the example folder");
      const failure = f.trace(id).find((event) => event.kind === "tool_output" && event.ts === timestamp(6));
      expect(failure?.output_summary).toContain("Exit code 1");
      expect(failure?.output_summary).toContain("FAIL: ran contract checks and received an invalid status");
      expect(failure?.output_summary).toContain("test result expected ready");
      expect(Buffer.byteLength(failure!.output_summary, "utf8")).toBeLessThanOrEqual(2048);
      const outputs = f.trace(id).filter((event) => event.kind === "tool_output");
      const invalidDays = outputs.find((event) => event.ts === timestamp(8));
      expect(invalidDays?.output_summary).toContain("Exit code " + actual.code);
      expect(invalidDays?.output_summary).toContain("--days must be a positive integer");
      const tapSummary = outputs.find((event) => event.ts === timestamp(10))?.output_summary;
      for (const line of ["TAP version 13", "# Subtest: arithmetic", "not ok 2 - arithmetic", "# fail 1"])
        expect(tapSummary).toContain(line);
    }),
  30_000,
);
