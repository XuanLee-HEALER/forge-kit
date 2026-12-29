import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { kit, sandbox } from "../helpers/sandbox";
import { redactionCanary, redactionFragments } from "../helpers/redaction-fixture";

test("T17 report masks ANSI-delimited repository names adjacent to diagnostic words", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const repo = "confidential-repository-b3-fixture";
    const dir = join(s.work, repo);
    const marker = s.privateFile(`${repo}/marker.txt`, "fixture\n");
    // B3's failed standalone stage emits an exact JSON record and a real terminal line.
    const nestedLine = JSON.stringify({
      message: `B3_NESTED_BEFORE\n${repo}\nB3_NESTED_AFTER`,
      colored: `B3_ESC_ANSI_BEFORE\x1b[31m${repo}\x1b[0mB3_ESC_ANSI_AFTER`,
    });
    const ansiLine = `B3_ANSI_BEFORE\x1b[31m${repo}\x1b[0mB3_ANSI_AFTER`;
    const ordinary = "catalog educate concatenate";
    const localLines = [nestedLine, ansiLine, ordinary, `marker ${marker}`, `alias ${realpathSync(marker)}`];
    s.privateFile(
      `${repo}/check.sh`,
      `cat <<'FIXTURE_LOG'\n${localLines.join("\n")}\nFIXTURE_LOG\nprintf 'API_TOKEN=%s\\n' '${redactionCanary}'\nprintf 'B3_FAILURE_REASON\\n' >&2\nexit 23\n`,
    );
    s.git(dir, "init", "-b", "main");
    s.git(dir, "config", "user.name", "Fixture");
    s.git(dir, "config", "user.email", "fixture@example.invalid");
    s.git(dir, "add", "--", "check.sh", "marker.txt");
    s.git(dir, "commit", "-m", "fixture");
    s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
    s.privateFile(".workbench/repos/cat.md", "# Short repository name\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        ...config,
        repos: [repo, "cat"],
        extensions: {
          actions: { check: { purpose: "verify", cwd: ".", argv: ["/bin/sh", "check.sh"] } },
          stages: { check: { action: "check" } },
          verification: { stages: ["check"] },
        },
      }),
    );
    const run = s.run([...cli, "instance", "run", "check"], dir);
    expect(run.code, run.err).toBe(23);
    expect(run.err).toContain("check exit 23");
    const logPath = run.err.trim().match(/(\/[^\n]*\/verify-[a-f0-9-]{36}\.log)$/)?.[1] ?? "";
    expect(isAbsolute(logPath)).toBe(true);
    expect(logPath.startsWith(realpathSync(s.work))).toBe(true);
    const log = readFileSync(logPath, "utf8");
    for (const value of [run.err, log]) {
      for (const line of [...localLines, "B3_FAILURE_REASON"]) expect(value).toContain(line);
      for (const secret of redactionFragments) expect(value).not.toContain(secret);
    }
    for (const secret of redactionFragments) expect(run.out).not.toContain(secret);

    const reportPath = join(s.root, "ansi-adjacency-report.json");
    writeVerificationReport(
      reportPath,
      { exit_code: run.code, stdout: run.out, stderr: run.err, log_path: logPath, log },
      { cwd: dir, repo },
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
    const projected = JSON.parse(report);
    expect(projected.exit_code).toBe(23);
    expect(projected.stderr).toContain("check exit 23");
    expect(projected.log_path).toMatch(/^\.workbench\//);
    expect(projected.log_path).toEndWith(basename(logPath));
    for (const value of [projected.stderr, projected.log]) {
      for (const text of [
        "B3_NESTED_BEFORE",
        "B3_NESTED_AFTER",
        "B3_ESC_ANSI_BEFORE",
        "B3_ESC_ANSI_AFTER",
        "B3_ANSI_BEFORE",
        "B3_ANSI_AFTER",
        "B3_FAILURE_REASON",
        ordinary,
      ]) {
        expect(value).toContain(text);
      }
    }
    expect(readFileSync(logPath, "utf8")).toBe(log);
  } finally {
    s.cleanup();
  }
});
