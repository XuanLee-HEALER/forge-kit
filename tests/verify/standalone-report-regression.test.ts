import { expect, test } from "bun:test";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { kit, sandbox } from "../helpers/sandbox";
import { redactionCanary, redactionFragments } from "../helpers/redaction-fixture";

test("T17 standalone subrepository verification preserves readable log paths and sanitizes the external report", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const repo = "private-standalone-repository-fixture";
    const dir = join(s.work, repo);
    const marker = s.privateFile(`${repo}/marker.txt`, "fixture\n");
    const runner = s.privateFile(`${repo}/check.sh`, "");
    s.git(dir, "init", "-b", "main");
    s.git(dir, "config", "user.name", "Fixture");
    s.git(dir, "config", "user.email", "fixture@example.invalid");
    s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        ...config,
        repos: [repo],
        extensions: {
          actions: {
            check: {
              purpose: "verify",
              cwd: repo,
              argv: ["/bin/sh", "check.sh", marker, "two words", "--"],
            },
          },
          stages: { check: { action: "check" } },
          verification: { stages: ["check"], timeout_ms: 1000 },
        },
      }),
    );
    const body = `printf 'safe-before %s\\n' '${repo}'
printf 'marker %s\\n' "$1"
printf 'alias %s\\n' '${realpathSync(marker)}'
printf 'FIXTURE_TOKEN=%s\\n' '${redactionCanary}'
test "$2" = "two words" && test "$3" = "--" || exit 82
printf 'safe-after\\n'
`;
    for (const [scenario, command] of [
      ["failure", "exit 19"],
      ["timeout", "exec sleep 15"],
      ["recovery", "exit 0"],
    ]) {
      writeFileSync(runner, body + command + "\n");
      s.git(dir, "add", "--", "check.sh", "marker.txt");
      s.git(dir, "commit", "-m", scenario);
      const run = s.run([...cli, "instance", "run", "check"], dir);
      const output = run.out + run.err;
      for (const secret of redactionFragments) expect(output).not.toContain(secret);
      expect(output).toContain("safe-before");
      expect(output).toContain("safe-after");
      let logPath = "";
      let log = "";
      if (scenario === "recovery") {
        expect(run.code).toBe(0);
      } else {
        expect(run.code).not.toBe(0);
        logPath = run.err.trim().match(/(\/[^\n]*\/verify-[a-f0-9-]{36}\.log)$/)?.[1] ?? "";
        expect(logPath.startsWith(realpathSync(s.work))).toBe(true);
        log = readFileSync(logPath, "utf8");
        expect(log).toContain("safe-before");
        expect(log).toContain("safe-after");
        for (const secret of redactionFragments) expect(log).not.toContain(secret);
        if (scenario === "failure") expect(run.err).toContain("check exit 19");
        else expect(log).toMatch(/timed out after|execution timeout|超时/i);
      }
      const reportPath = join(s.root, "standalone-report.json");
      writeVerificationReport(
        reportPath,
        { exit_code: run.code, stdout: run.out, stderr: run.err, log_path: logPath, log },
        {
          cwd: dir,
          repo,
        },
      );
      const report = readFileSync(reportPath, "utf8");
      for (const privateValue of [
        repo,
        s.root,
        realpathSync(s.root),
        marker,
        realpathSync(marker),
        ...redactionFragments,
      ]) {
        expect(report).not.toContain(privateValue);
      }
      expect(report).toContain("safe-before");
      expect(report).toContain("safe-after");
      expect(JSON.parse(report).exit_code).toBe(run.code);
      if (logPath) expect(JSON.parse(report).log_path).toMatch(/^\.workbench\//);
      if (scenario === "failure") expect(report).toContain("check exit 19");
      if (scenario === "timeout") expect(report).toMatch(/timed out after|execution timeout|超时/i);
    }
  } finally {
    s.cleanup();
  }
}, 20_000);
