import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { kit, sandbox } from "../helpers/sandbox";
import { redactionCanary, redactionFragments } from "../helpers/redaction-fixture";

test("T17 report redacts nested JSON log escapes while preserving local CLI evidence", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const repo = "sample-widget";
    const id = `${repo}-fix`;
    const dir = join(s.work, repo);
    const marker = s.privateFile(`${repo}/marker.txt`, "baseline\n");
    s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
    s.privateFile(".workbench/repos/cat.md", "# Short repository name\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(".workbench/workbench.yaml", stringify({ ...config, repos: [repo, "cat"] }));
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", "--", "marker.txt");
    git("commit", "-m", "baseline");
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", "feature-report");
    s.privateFile(`${repo}/marker.txt`, "candidate\n");
    const logLines = [
      JSON.stringify({ message: `checking\n${repo}\nnewline-finished` }),
      JSON.stringify({ message: `color-start \x1b[31m${repo}\x1b[0m color-finished` }),
      JSON.stringify({ nested: JSON.stringify({ message: `nested-check\n${repo}` }) }),
      JSON.stringify({ nested: JSON.stringify({ message: `\x1b[32m${repo}\x1b[0m nested-finished` }) }),
      `real-color \x1b[31m${repo}\x1b[0m real-finished`,
      JSON.stringify({ message: "checking\ncat", detail: "catalog educate concatenate" }),
      `marker ${marker}`,
      `alias ${realpathSync(marker)}`,
      "safe-after",
    ];
    s.privateFile(
      `${repo}/check.sh`,
      `cat <<'FIXTURE_LOG'\nsafe-before\n${logLines.join("\n")}\nFIXTURE_LOG\nprintf 'FIXTURE_TOKEN=%s\\n' '${redactionCanary}'\nexit 19\n`,
    );
    git("add", "--", "marker.txt", "check.sh");
    git("commit", "-m", "candidate");
    const head = git("rev-parse", "HEAD");
    s.ok([
      ...cli,
      "ledger",
      "open",
      "--id",
      id,
      "--title",
      id,
      "--repo",
      repo,
      "--branch",
      "feature-report",
      "--worktree",
      dir,
      "--base",
      base,
      "--head",
      head,
      "--depth",
      "targeted",
      "--endpoint",
      "local",
    ]);
    s.privateFile(
      `.workbench/specs/${id}/scope.md`,
      "Verify the report boundary.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    s.ok([...cli, "ledger", "freeze", id]);
    const command = ["/bin/sh", "check.sh", marker];
    const run = s.run(
      [...cli, "verify", "--task", id, "--repo", repo, "--kind", "test", "--", ...command],
      dir,
    );
    expect(run.code).toBe(1);
    const local = JSON.parse(run.out);
    expect(local).toMatchObject({
      ok: false,
      task_id: id,
      head,
      results: [{ kind: "test", command, exit_code: 19 }],
    });
    const result = local.results[0];
    expect(isAbsolute(result.log_path)).toBe(true);
    const log = readFileSync(result.log_path, "utf8");
    for (const line of ["safe-before", ...logLines]) {
      expect(log).toContain(line);
      expect(result.output_excerpt).toContain(line);
    }
    for (const secret of redactionFragments) {
      expect(run.out + run.err).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    const event = JSON.parse(s.ok([...cli, "ledger", "status", "--task", id, "--json"]))
      .events.filter(
        (entry: { event_type: string; payload_json: string }) =>
          entry.event_type === "EVIDENCE_CAPTURED" && JSON.parse(entry.payload_json).kind === "test",
      )
      .at(-1);
    expect(event.sha).toBe(head);
    expect(JSON.parse(event.payload_json)).toMatchObject({
      status: "fail",
      meta: { log_path: result.log_path, output_sha256: result.output_sha256, exit_code: 19 },
    });
    expect(result.output_sha256).toMatch(/^[a-f0-9]{64}$/);
    const reportPath = join(s.root, "escaped-log-report.json");
    writeVerificationReport(reportPath, { ...local, log, evidence_seq: event.seq }, { cwd: dir, repo });
    const report = readFileSync(reportPath, "utf8");
    for (const privateValue of [
      repo,
      s.root,
      realpathSync(s.root),
      marker,
      realpathSync(marker),
      ...redactionFragments,
    ]) {
      expect(report.includes(privateValue)).toBe(false);
    }
    expect(report.includes("\\ncat")).toBe(false);
    const projected = JSON.parse(report);
    expect(projected).toMatchObject({ ok: false, head, results: [{ kind: "test", exit_code: 19 }] });
    for (const value of [projected.log, projected.results[0].output_excerpt]) {
      for (const text of [
        "safe-before",
        "checking",
        "newline-finished",
        "color-start",
        "color-finished",
        "nested-check",
        "nested-finished",
        "real-color",
        "real-finished",
        "catalog educate concatenate",
        "safe-after",
      ])
        expect(value).toContain(text);
    }
    expect(projected.task_id).toEndWith("-fix");
    expect(projected.results[0].log_path).toStartWith(`.workbench/runs/${projected.task_id}/verify/`);
    expect(projected.results[0].log_path).toEndWith(result.log_path.split("/").at(-1));
    expect(projected.results[0].output_sha256).toBe(result.output_sha256);
    expect(projected.evidence_seq).toBe(event.seq);
    expect(readFileSync(result.log_path, "utf8")).toBe(log);
  } finally {
    s.cleanup();
  }
});
