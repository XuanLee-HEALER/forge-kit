import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { releaseCLI } from "../helpers/historical-kit";
import { commandSummary } from "../helpers/redaction-fixture";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

test(
  "R01 and R02 keep an entire shell-quoted sensitive value out of summaries and verification logs",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const task = f.open(repo, "shell-secret");
      const parts = ["EscapePart791", "EscapeTail437", "JoinPart602", "JoinTail517"];
      const [escapePart, escapeTail, joinPart, joinTail] = parts;
      const command = `fixture-capture safe-before --password=${escapePart}\\ ${escapeTail} --token '${joinPart}'" ${joinTail}" safe-after`;
      writeFileSync(
        join(f.s.bin, "fixture-capture"),
        "#!/usr/bin/env bun\nconsole.log(JSON.stringify(process.argv.slice(2)));\n",
        { mode: 0o755 },
      );
      // Confirm that the shell supplies two whole sensitive values to the fixture.
      const actual = JSON.parse(f.s.ok(["bash", "-c", command]));
      expect(actual).toEqual([
        "safe-before",
        "--password=" + escapePart + " " + escapeTail,
        "--token",
        joinPart + " " + joinTail,
        "safe-after",
      ]);

      const summary = commandSummary(f.s, command);
      expect(typeof JSON.parse(summary).redacted).toBe("string");
      const commandFile = f.s.privateFile("synthetic-command.txt", command + "\n");
      writeFileSync(join(f.s.bin, "fixture-log"), '#!/bin/sh\ncat "$1"\n', { mode: 0o755 });
      const raw = f.call(
        "verify",
        "--task",
        task.id,
        "--repo",
        repo.name,
        "--kind",
        "test",
        "--",
        "fixture-log",
        commandFile,
      );
      const result = success(raw);
      expect(result.ok).toBe(true);
      const { output_excerpt, log_path } = result.results[0];
      const receipt = task.evidence().at(-1)!.receipt;
      expect(receipt.meta.output_excerpt).toBe(output_excerpt);
      expect(receipt.meta.log_path).toBe(log_path);
      const reportPath = join(f.s.root, "shell-secret-report.json");
      writeVerificationReport(reportPath, result, { cwd: f.s.work, repo: repo.name });
      const report = readFileSync(reportPath, "utf8");
      expect(JSON.parse(report).results[0].log_path).toMatch(/^\.workbench\//);
      for (const path of [f.s.root, realpathSync(f.s.root)]) expect(report).not.toContain(path);
      for (const text of [
        summary,
        commandSummary(f.s, command, true),
        raw.out + raw.err,
        output_excerpt,
        readFileSync(log_path, "utf8"),
        report,
        JSON.stringify(receipt),
      ]) {
        expect(text).toContain("safe-before");
        expect(text).toContain("safe-after");
        for (const part of parts) expect(text).not.toContain(part);
      }
    }),
  30_000,
);
