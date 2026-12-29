import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox } from "../helpers/sandbox";
import { redactionCanary, redactionFragments } from "../helpers/redaction-fixture";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

type Lifecycle = Parameters<Parameters<typeof withLifecycle>[1]>[0];

function verification(f: Lifecycle, repo: ReturnType<Lifecycle["initRepo"]>, id: string) {
  const task = f.open(repo, id);
  const call = (kind: string, ...command: string[]) =>
    f.call("verify", "--task", id, "--repo", repo.name, "--kind", kind, "--", ...command);
  const freezeSeq = f.ledger("spec-status", id).freeze_seq;
  const receipts = () =>
    task.evidence().filter((event) => ["lint", "test", "build", "hurl"].includes(event.receipt.kind));
  function checkResult(result: ReturnType<typeof call>, kind: string, command: string[], exitCode: number) {
    const passed = exitCode === 0;
    expect(result.code, result.out + result.err).toBe(passed ? 0 : 1);
    const summary = JSON.parse(result.out);
    expect(summary).toMatchObject({ ok: passed, task_id: id, head: repo.head() });
    expect(summary.results).toHaveLength(1);
    const observed = summary.results[0];
    expect(observed).toMatchObject({
      kind,
      command,
      exit_code: exitCode,
    });
    expect(typeof observed.output_excerpt, result.out).toBe("string");
    expect(typeof observed.log_path, result.out).toBe("string");
    const latest = receipts().at(-1)!;
    expect(latest).toMatchObject({
      sha: repo.head(),
      repo: repo.name,
      receipt: {
        kind,
        status: passed ? "pass" : "fail",
        meta: {
          command,
          exit_code: exitCode,
          freeze_seq: freezeSeq,
          mode: "targeted",
          output_excerpt: observed.output_excerpt,
          log_path: observed.log_path,
        },
      },
    });
    const reportPath = join(f.s.root, "verification-report.json");
    writeVerificationReport(reportPath, summary, { cwd: f.s.work, repo: repo.name });
    const report = readFileSync(reportPath, "utf8");
    for (const path of [f.s.root, realpathSync(f.s.root)]) expect(report).not.toContain(path);
    expect(JSON.parse(report).results[0].log_path).toMatch(/^\.workbench\//);
    expect(JSON.parse(report)).toMatchObject({ ok: passed, results: [{ exit_code: exitCode }] });
    expect(task.status().task.status).toBe("OPEN");
    return { summary, latest, report, log: readFileSync(observed.log_path, "utf8") };
  }
  return { call, receipts, checkResult };
}

test(
  "V01 installed targeted verification preserves argv and executes all four kinds",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const report = join(f.s.root, "actual-argv.jsonl");
      const unintended = join(f.s.root, "unexpected-shell-action");
      const runner = `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const {GOFLAGS, GOENV, NODE_OPTIONS, BUN_OPTIONS} = process.env;
appendFileSync(${JSON.stringify(report)}, JSON.stringify({
  argv: process.argv.slice(2), env: {GOFLAGS, GOENV, NODE_OPTIONS, BUN_OPTIONS}
}) + "\\n");
console.log("fixture runner executed");
`;
      for (const name of ["go", "tsc"]) writeFileSync(join(f.s.bin, name), runner, { mode: 0o755 });
      writeFileSync(join(repo.dir, "check-runner"), runner, { mode: 0o755 });
      repo.git("add", "--", "check-runner");
      repo.git("commit", "-m", "Add executable contract runner");
      const { call, receipts, checkResult } = verification(f, repo, "argv-contract");
      f.s.env.GOFLAGS = "-n";
      const args = ["", "two words", `$(touch ${unintended}); * | &`, "--", "尾部"];
      const expected = [
        ["lint", "tsc", "--listFilesOnly"],
        ["test", "go", "test"],
        ["build", "./check-runner"],
        ["hurl", "./check-runner"],
      ] as const;
      for (const [kind, ...prefix] of expected) {
        const command = [...prefix, ...args];
        const { log, report } = checkResult(call(kind, ...command), kind, command, 0);
        expect(JSON.parse(report).results[0].command).toEqual(
          command.map((arg) => arg.replace(unintended, "[redacted path]")),
        );
        expect(log).toContain("fixture runner executed");
      }
      expect(
        readFileSync(report, "utf8")
          .trim()
          .split("\n")
          .map((row) => JSON.parse(row)),
      ).toEqual(
        expected.map(([, , ...leading]) => ({ argv: [...leading, ...args], env: { GOFLAGS: "-n" } })),
      );
      expect(existsSync(unintended)).toBe(false);
      expect(receipts().map((event) => event.receipt.status)).toEqual(["pass", "pass", "pass", "pass"]);
      expect(repo.git("status", "--porcelain")).toBe("");
    }),
  30_000,
);

test(
  "V02 and R02–R03 preserve actual exit semantics and redact logs, excerpts, and ledger events",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const marker = join(f.s.root, "saw-unmodified-arguments");
      const secretFile = join(f.s.root, "synthetic-secret");
      writeFileSync(secretFile, redactionCanary, { mode: 0o600 });
      const pem = ["fixturePemFirstHalf89", "fixturePemSecondHalf76"];
      const runner = join(f.s.bin, "exit-runner");
      writeFileSync(
        runner,
        `#!/usr/bin/env bun
import { readFileSync, writeFileSync, writeSync } from "node:fs";
const [mode, secret] = process.argv.slice(2);
const expected = readFileSync(${JSON.stringify(secretFile)}, "utf8");
if (mode === "silent") process.exit(0);
if (secret !== expected) process.exit(82);
writeFileSync(${JSON.stringify(marker)}, mode + " received argv unchanged");
const output = mode === "fail" ? "PASS 9 tests" : "0 tests";
for (const part of [
  output + "\\n可见开始 FIXTURE_TO",
  "KEN=fixtureAssignmentPartTest " + secret.slice(0, 9),
  secret.slice(9) + "\\n-----BEGIN EC PRIVATE KEY-----\\n",
  ${JSON.stringify(pem[0])} + "\\n",
  ${JSON.stringify(pem[1])} + "\\n-----END EC PRIVATE KEY-----\\n",
  "可见结束",
]) {
  writeSync(1, part);
  await Bun.sleep(15);
}
writeSync(1, "\\ntail without newline");
writeSync(2, "stderr safe line\\n");
writeSync(1, "\\nfinal secret: " + secret);
process.exit(mode === "fail" ? 19 : 0);
`,
        { mode: 0o755 },
      );
      const { call, checkResult, receipts } = verification(f, repo, "exit-contract");
      const logPaths = new Set<string>();
      for (const [mode, code] of [
        ["zero", 0],
        ["fail", 19],
        ["recover", 0],
      ] as const) {
        const raw = call("test", "exit-runner", mode, redactionCanary);
        // A mask may retain the public provider prefix.
        const command = JSON.parse(raw.out).results[0].command;
        expect(command.slice(0, 2)).toEqual(["exit-runner", mode]);
        expect(command).toHaveLength(3);
        const { latest, log, report } = checkResult(raw, "test", command, code);
        logPaths.add(latest.receipt.meta.log_path);
        for (const output of [raw.out + raw.err, latest.payload_json, log, report]) {
          for (const secret of [...redactionFragments, ...pem, "fixtureAssignmentPartTest"]) {
            expect(output).not.toContain(secret);
          }
          expect(output).toContain(mode === "fail" ? "PASS 9 tests" : "0 tests");
          for (const safe of [
            "可见开始",
            "可见结束",
            "tail without newline",
            "stderr safe line",
            "final secret:",
          ]) {
            expect(output).toContain(safe);
          }
        }
        expect(readFileSync(marker, "utf8")).toBe(mode + " received argv unchanged");
      }
      const empty = checkResult(call("test", "exit-runner", "silent"), "test", ["exit-runner", "silent"], 0);
      expect(empty.summary.results[0].output_excerpt).toBe("");
      expect(empty.log).toBe("");
      logPaths.add(empty.latest.receipt.meta.log_path);
      expect(logPaths.size).toBe(4);
      expect(receipts().map((event) => event.receipt.status)).toEqual(["pass", "fail", "pass", "pass"]);
    }),
  30_000,
);

test(
  "V03 unusable, no-op, and recursive programs cannot produce successful receipts",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const marker = join(f.s.root, "runner-started");
      const source = `#!/bin/sh\nprintf started > "${marker}"\n`;
      writeFileSync(join(repo.dir, "no-execute"), source, { mode: 0o644 });
      repo.git("add", "--", "no-execute");
      repo.git("commit", "-m", "Track a runner without execute permission");
      const bogus = ["true", "false", ":", "echo", "printf"];
      for (const name of [...bogus, "forge"]) writeFileSync(join(f.s.bin, name), source, { mode: 0o755 });
      writeFileSync(join(f.s.bin, "fixture-executable"), source, { mode: 0o755 });
      const { call, receipts } = verification(f, repo, "refusal-contract");
      for (const command of [
        [],
        ["unknown-fixture-runner"],
        ["./no-execute"],
        ...bogus.map((program) => [program, "data"]),
        ["forge", "verify"],
        [f.s.forge, "ship"],
      ]) {
        const result = call("test", ...command);
        expect(result.code, result.out + result.err).not.toBe(0);
        const diagnostic = result.out + result.err;
        expect(diagnostic).toMatch(
          /command|executable|runner|recursive|verify|ship|not found|不可执行|找不到|验证|递归/i,
        );
        if (command[1] === "verify" || command[1] === "ship") {
          expect(diagnostic).toMatch(/recursive|runner|executable|递归/i);
        }
        expect(existsSync(marker)).toBe(false);
        expect(receipts().some((event) => event.receipt.status === "pass")).toBe(false);
      }
      expect(success(call("test", "fixture-executable")).ok).toBe(true);
      expect(readFileSync(marker, "utf8")).toBe("started");
    }),
  30_000,
);

test(
  "V04 launch, signal, and timeout failures retain diagnostics and permit retry",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const { call, receipts, checkResult } = verification(f, repo, "failure-contract");
      const configPath = ".workbench/workbench.yaml";
      const config = parse(f.s.read(configPath));
      config.extensions.verification.timeout_ms = 1_000;
      f.s.privateFile(configPath, stringify(config));
      const pidPath = join(f.s.root, "timed-runner.pid");
      const runner = join(f.s.bin, "fixture-failure");
      writeFileSync(runner, "#!/nonexistent/fixture-interpreter\n", { mode: 0o755 });
      const failures = [
        ["launch", /ENOENT|spawn|cannot start|failed to start|无法启动/i],
        ["signal", /SIGTERM|terminated by|收到信号/i],
        ["timeout", /timed out after|execution timeout|超时/i],
      ] as const;
      for (const [failure, message] of failures) {
        if (failure === "signal") writeFileSync(runner, "#!/bin/sh\necho before-signal\nkill -TERM $$\n");
        if (failure === "timeout")
          writeFileSync(runner, `#!/bin/sh\necho $$ > "${pidPath}"\necho before-timeout\nexec sleep 15\n`);
        const result = call("test", "fixture-failure");
        expect(result.code, result.out + result.err).not.toBe(0);
        const failed = receipts().at(-1)!.receipt;
        expect(failed.status).toBe("fail");
        expect(failed.meta.exit_code).not.toBe(0);
        expect(failed.meta.output_excerpt).toMatch(message);
        expect(readFileSync(failed.meta.log_path, "utf8")).toMatch(message);
        if (failure !== "launch") {
          expect(JSON.parse(result.out)).toMatchObject({
            ok: false,
            results: [
              {
                exit_code: failed.meta.exit_code,
                log_path: failed.meta.log_path,
                output_excerpt: failed.meta.output_excerpt,
              },
            ],
          });
        }
        if (failure !== "launch") {
          const reportPath = join(f.s.root, "failure-report.json");
          writeVerificationReport(reportPath, JSON.parse(result.out), { cwd: f.s.work, repo: repo.name });
          const report = readFileSync(reportPath, "utf8");
          expect(report).toMatch(message);
          expect(report).not.toContain(f.s.root);
          expect(report).not.toContain(realpathSync(f.s.root));
          expect(JSON.parse(report).results[0]).toMatchObject({
            exit_code: failed.meta.exit_code,
            log_path: expect.stringMatching(/^\.workbench\//),
          });
        }
        if (failure === "timeout") {
          const pid = Number(readFileSync(pidPath, "utf8"));
          expect(pid).toBeGreaterThan(1);
          const state = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)]);
          expect(state.exitCode !== 0 || state.stdout.toString().trim().startsWith("Z")).toBe(true);
        }
      }
      writeFileSync(runner, "#!/bin/sh\necho recovered\n");
      checkResult(call("test", "fixture-failure"), "test", ["fixture-failure"], 0);
      expect(receipts().map((event) => event.receipt.status)).toEqual(["fail", "fail", "fail", "pass"]);
    }),
  30_000,
);
