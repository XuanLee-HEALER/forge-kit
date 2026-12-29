import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { kit, sandbox } from "../helpers/sandbox";
import { redactionCanary, redactionFragments } from "../helpers/redaction-fixture";

function repositoryFixture() {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const repo = "private-report-widget";
    const id = `${repo}-fix`;
    const dir = join(s.work, repo);
    const marker = s.privateFile(`${repo}/marker.txt`, "baseline\n");
    s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(".workbench/workbench.yaml", stringify({ ...config, repos: [repo] }));
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", "--", "marker.txt");
    git("commit", "-m", "baseline");
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", "feature-report");
    s.privateFile(`${repo}/marker.txt`, "candidate\n");
    s.privateFile(
      `${repo}/check.sh`,
      `printf 'safe-before\\n\\033[31m%s\\033[0m\\n正在验证%s仓库\\n' '${repo}' '${repo}'\nprintf 'marker %s\\n' "$1"\nprintf 'alias %s\\n' '${realpathSync(marker)}'\nprintf 'FIXTURE_TOKEN=%s\\n' '${redactionCanary}'\nprintf 'safe-after\\n'\nexit 19\n`,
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
    const call = (...args: string[]) =>
      s.run([...cli, "verify", "--task", id, "--repo", repo, "--kind", "test", ...args], dir);
    const evidence = () => JSON.parse(s.ok([...cli, "ledger", "status", "--task", id, "--json"])).events;
    return { s, repo, id, dir, marker, head, call, evidence };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

test("T17 legacy malformed fixture arguments retain directly readable logs from the child repository", () => {
  const f = repositoryFixture();
  try {
    for (const [args, diagnostic] of [
      [["--fixture-env", "FORGE_FIXTURE_INPUT=marker.txt"], "Expected --fixture-env NAME=/absolute/file"],
      [
        [
          "--fixture-env",
          `FORGE_FIXTURE_INPUT=${f.marker}`,
          "--fixture-env",
          `FORGE_FIXTURE_INPUT=${f.marker}`,
        ],
        "Duplicate fixture name: FORGE_FIXTURE_INPUT",
      ],
    ] as const) {
      const run = f.call(...args, "--", "/bin/sh", "check.sh", f.marker);
      expect(run.code).toBe(1);
      expect(run.err).toContain(diagnostic);
      const path = run.err.trim().split("\n").at(-1)!;
      expect(isAbsolute(path)).toBe(true);
      const log = readFileSync(resolve(f.dir, path), "utf8");
      expect(log).toContain(diagnostic);
      for (const secret of redactionFragments) {
        expect(run.out + run.err).not.toContain(secret);
        expect(log).not.toContain(secret);
      }
    }
  } finally {
    f.s.cleanup();
  }
});

test("T17 report hides repository names adjoining ANSI, Chinese text and task-reference suffixes", () => {
  const f = repositoryFixture();
  try {
    const command = ["/bin/sh", "check.sh", f.marker];
    const run = f.call("--", ...command);
    expect(run.code).toBe(1);
    const local = JSON.parse(run.out);
    expect(local).toMatchObject({
      ok: false,
      task_id: f.id,
      head: f.head,
      results: [{ kind: "test", command, exit_code: 19 }],
    });
    const result = local.results[0];
    expect(isAbsolute(result.log_path)).toBe(true);
    expect(result.log_path).toContain(`/${f.id}/`);
    const log = readFileSync(result.log_path, "utf8");
    for (const localText of [
      f.repo,
      `\x1b[31m${f.repo}\x1b[0m`,
      `正在验证${f.repo}仓库`,
      f.marker,
      "safe-before",
      "safe-after",
    ]) {
      expect(log).toContain(localText);
      expect(result.output_excerpt).toContain(localText);
    }
    for (const secret of redactionFragments) {
      expect(run.out + run.err).not.toContain(secret);
      expect(log).not.toContain(secret);
    }
    const event = f
      .evidence()
      .filter(
        (entry: { event_type: string; payload_json: string }) =>
          entry.event_type === "EVIDENCE_CAPTURED" && JSON.parse(entry.payload_json).kind === "test",
      )
      .at(-1);
    expect(event.sha).toBe(f.head);
    expect(JSON.parse(event.payload_json)).toMatchObject({
      status: "fail",
      meta: { log_path: result.log_path, output_sha256: result.output_sha256, exit_code: 19 },
    });
    expect(result.output_sha256).toMatch(/^[a-f0-9]{64}$/);
    const reportPath = join(f.s.root, "report.json");
    writeVerificationReport(
      reportPath,
      { ...local, log, evidence_seq: event.seq },
      { cwd: f.dir, repo: f.repo },
    );
    const report = readFileSync(reportPath, "utf8");
    for (const privateValue of [
      f.repo,
      f.s.root,
      realpathSync(f.s.root),
      f.marker,
      realpathSync(f.marker),
      ...redactionFragments,
    ]) {
      expect(report).not.toContain(privateValue);
    }
    const projected = JSON.parse(report);
    expect(projected).toMatchObject({ ok: false, head: f.head, results: [{ kind: "test", exit_code: 19 }] });
    expect(projected.log).toContain("正在验证");
    expect(projected.log).toContain("仓库");
    expect(projected.log).toContain("safe-before");
    expect(projected.log).toContain("safe-after");
    expect(projected.task_id).toEndWith("-fix");
    expect(projected.results[0].log_path).toStartWith(`.workbench/runs/${projected.task_id}/verify/`);
    expect(projected.results[0].log_path).toEndWith(result.log_path.split("/").at(-1));
    expect(projected.results[0].output_sha256).toBe(result.output_sha256);
    expect(projected.evidence_seq).toBe(event.seq);
    expect(projected.results[0].output_excerpt).toContain("safe-after");
  } finally {
    f.s.cleanup();
  }
});
