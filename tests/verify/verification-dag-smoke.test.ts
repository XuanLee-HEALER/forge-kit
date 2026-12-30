import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { reviewSession } from "../helpers/review-session";
import { bootstrap, sandbox } from "../helpers/sandbox";
import { success } from "../helpers/lifecycle-fixture";

const stageIds = ["build", "docs", "test"];
const timeout = 60_000;

// Every command uses the candidate checkout's real launcher with only disposable account state.
function smoke(name: string, run: (f: ReturnType<typeof fixture>) => void) {
  const s = sandbox();
  s.env.FORGE_UI_DISABLE_REGISTRY = "1";
  const evidence: unknown[] = [];
  try {
    run(fixture(s, evidence));
  } finally {
    const output = process.env.FORGE_DAG_SMOKE_EVIDENCE_DIR;
    if (output) {
      mkdirSync(output, { recursive: true });
      writeFileSync(join(output, `${name}.json`), JSON.stringify(evidence, null, 2) + "\n");
    }
    s.cleanup();
  }
}

function fixture(s: ReturnType<typeof sandbox>, evidence: unknown[]) {
  const call = (...args: string[]) => {
    const result = s.run([bootstrap, ...args]);
    evidence.push({ command: ["./bin/forge", ...args], ...result });
    return result;
  };
  const ledger = (...args: string[]) => success(call("ledger", ...args));
  expect(call("init", s.work).code).toBe(0);
  expect(call("sync", s.work).code).toBe(0);
  s.env.FORGE_SESSION_ID = "fixture-main";
  const configPath = ".workbench/workbench.yaml";
  const original = parse(s.read(configPath));
  const tracePath = join(s.root, "trace.log");
  const input = join(s.root, "stage-codes.json");
  function configure(
    codes: number[],
    dependencies: Record<string, readonly string[]> = {},
    failFast?: boolean,
  ) {
    writeFileSync(input, JSON.stringify(codes));
    const actions = Object.fromEntries(
      stageIds.map((id, index) => [
        id,
        {
          purpose: "verify",
          argv: [
            "bun",
            "-e",
            `import {appendFileSync, readFileSync} from "node:fs";
const code = JSON.parse(readFileSync(${JSON.stringify(input)}, "utf8"))[${index}];
appendFileSync(${JSON.stringify(tracePath)}, ${JSON.stringify(id + "\n")});
console.log(${JSON.stringify(id + " fixture result")}, code);
process.exit(code);`,
          ],
        },
      ]),
    );
    const stages = Object.fromEntries(
      stageIds.map((id) => [
        id,
        {
          action: id,
          ...(dependencies[id] ? { depends_on: dependencies[id] } : {}),
        },
      ]),
    );
    s.privateFile(
      configPath,
      stringify({
        ...original,
        repos: ["service"],
        extensions: {
          actions,
          stages,
          delivery: { endpoint: "local" },
          verification: {
            environment: "worktree",
            stages: stageIds,
            ...(failFast === undefined ? {} : { fail_fast: failFast }),
          },
        },
      }),
    );
  }
  configure([0, 0, 0]);
  const repo = join(s.work, "service");
  const bare = join(s.root, "remote.git");
  mkdirSync(repo);
  const git = (...args: string[]) => s.git(repo, ...args).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Smoke fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(repo, "contract.txt"), "fixture\n");
  writeFileSync(
    join(repo, "targeted.test.ts"),
    'import {expect,test} from "bun:test"; test("fixture",()=>expect(1).toBe(1));\n',
  );
  git("add", "contract.txt", "targeted.test.ts");
  git("commit", "-m", "Baseline");
  const base = git("rev-parse", "HEAD");
  s.git(s.root, "init", "--bare", "-b", "main", bare);
  git("remote", "add", "origin", bare);
  git("push", "origin", "main");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git("switch", "-c", "feature/fixture");
  writeFileSync(join(repo, "product.txt"), "candidate\n");
  git("add", "product.txt");
  git("commit", "-m", "Candidate");
  const head = git("rev-parse", "HEAD");
  const id = "dag-smoke";
  const open = () => {
    ledger(
      "open",
      id,
      "--title",
      "Verification smoke",
      "--endpoint",
      "local",
      "--depth",
      "targeted",
      "--repo",
      "service",
      "--branch",
      "feature/fixture",
      "--base",
      base,
      "--head",
      head,
      "--worktree",
      repo,
    );
    s.privateFile(
      `.workbench/specs/${id}/scope.md`,
      "Exercise the verification fixture.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    ledger("freeze", id, "--lock-tests", "contract.txt");
    const report = s.privateFile(`.workbench/runs/${id}/review.md`, "Reviewed fixture candidate.\n");
    ledger(
      "review-record",
      id,
      "--repo",
      "service",
      "--branch",
      "feature/fixture",
      "--base",
      base,
      "--head",
      head,
      "--role",
      "quality",
      "--status",
      "pass",
      "--summary",
      "Reviewed fixture",
      "--report",
      report,
      "--session-id",
      reviewSession("fixture-reviewer"),
    );
  };
  const trace = () => (existsSync(tracePath) ? readFileSync(tracePath, "utf8").trim().split("\n") : []);
  const status = () => ledger("status", "--task", id, "--json");
  const receipts = () =>
    status()
      .events.filter((event: { event_type: string }) => event.event_type === "EVIDENCE_CAPTURED")
      .map((event: { payload_json: string; seq: number }) => ({
        ...event,
        receipt: JSON.parse(event.payload_json),
      }));
  function verify(code: number, executed: string[], recorded = executed) {
    const start = trace().length;
    const previous = receipts().filter((row: { receipt: { kind: string } }) => row.receipt.kind === "verify");
    const result = call("verify", "--task", id, "--repo", "service", "--mode", "all");
    const actual = trace().slice(start);
    evidence.push({ trace: actual });
    expect(result.code, result.out + result.err).toBe(code);
    expect(actual).toEqual(executed);
    const summary = JSON.parse(result.out);
    expect(summary.ok).toBe(code === 0);
    expect(summary.reused).not.toBe(true);
    expect(summary.results.map((row: { stage: string }) => row.stage)).toEqual(recorded);
    const full = receipts().filter((row: { receipt: { kind: string } }) => row.receipt.kind === "verify");
    expect(full.length).toBe(previous.length + 1);
    const last = full.at(-1)!;
    evidence.push({ full_receipt: last });
    expect(last).toMatchObject({
      sha: head,
      repo: "service",
      branch: "feature/fixture",
      receipt: {
        kind: "verify",
        status: code === 0 ? "pass" : "fail",
        meta: { mode: "all", freeze_seq: status().spec.freeze_seq, selected_stages: stageIds },
      },
    });
    expect(last.receipt.meta.stages.map((row: { stage: string }) => row.stage)).toEqual(recorded);
    return last;
  }
  const waiver = (stage: string) =>
    call(
      "ledger",
      "waiver",
      "create",
      "--task",
      id,
      "--repo",
      "service",
      "--sha",
      head,
      "--stage",
      stage,
      "--reason",
      "Accept fixture failure temporarily",
    );
  return {
    s,
    call,
    ledger,
    configure,
    open,
    verify,
    trace,
    waiver,
    receipts,
    id,
    repo,
    bare,
    base,
    head,
    git,
    evidence,
  };
}

test(
  "A: detect two failures and reverify once after independent approvals",
  () =>
    smoke("A", (f) => {
      f.configure([0, 19, 23]);
      f.open();
      const failed = f.verify(1, stageIds);
      expect(failed.receipt.meta.stages.map((row: { exit_code: number }) => row.exit_code)).toEqual([
        0, 19, 23,
      ]);
      const docs = success(f.waiver("docs"));
      const testWaiver = success(f.waiver("test"));
      expect(docs.waiver_id).not.toBe(testWaiver.waiver_id);
      for (const [stage, waiver] of [
        ["docs", docs],
        ["test", testWaiver],
      ] as const) {
        expect(waiver).toMatchObject({ stage_id: stage, status: "PENDING", failure_seq: failed.seq });
        const hook = f.s.hook("UserPromptSubmit", {
          session_id: "fixture-main",
          prompt: `批准 ${waiver.waiver_id}`,
        });
        f.evidence.push({ hook: "UserPromptSubmit", waiver: waiver.waiver_id, result: hook });
      }
      const approved = f.ledger("waiver", "list", "--task", f.id);
      expect(approved).toHaveLength(2);
      for (const waiver of [docs, testWaiver])
        expect(approved).toContainEqual(
          expect.objectContaining({
            waiver_id: waiver.waiver_id,
            status: "APPROVED",
            approval_seq: expect.any(Number),
          }),
        );
      expect(
        success(
          f.call(
            "verify",
            "--task",
            f.id,
            "--repo",
            "service",
            "--kind",
            "test",
            "--",
            "bun",
            "test",
            "./targeted.test.ts",
          ),
        ).ok,
      ).toBe(true);
      const targeted = f.receipts().at(-1)!;
      const passed = f.verify(0, ["docs", "test"], stageIds);
      expect(passed.receipt.meta.stages[0]).toMatchObject({
        stage: "build",
        exit_code: 0,
        reused: true,
        reused_from_seq: failed.seq,
        reused_from_sha: failed.sha,
      });
      for (const [stage, exit, waiver] of [
        ["docs", 19, docs],
        ["test", 23, testWaiver],
      ] as const) {
        const row = approved.find((item: { waiver_id: string }) => item.waiver_id === waiver.waiver_id);
        expect(passed.receipt.meta.stages).toContainEqual(
          expect.objectContaining({
            stage,
            exit_code: exit,
            waiver_id: waiver.waiver_id,
            waiver_approval_seq: row.approval_seq,
            targeted_seq: targeted.seq,
          }),
        );
      }
      expect(success(f.call("ledger", "readiness", f.id, "--json"))).toMatchObject({ ready: true });
    }),
  timeout,
);

test(
  "B: failed build blocks its dependent test while independent docs execute",
  () =>
    smoke("B", (f) => {
      f.configure([19, 0, 0], { test: ["build"] });
      f.open();
      const result = f.verify(1, ["build", "docs"]);
      expect(result.receipt.meta.stages.map((row: { exit_code: number }) => row.exit_code)).toEqual([19, 0]);
      expect(result.receipt.meta.blocked_stages).toEqual([
        { id: "test", reason: "dependency_failed", blocked_by: ["build"], duration_ms: 0 },
      ]);
      const blocked = f.waiver("test");
      expect(blocked.code, blocked.out + blocked.err).not.toBe(0);
    }),
  timeout,
);

test(
  "C: doctor and verify both reject a dependency cycle and an unknown stage",
  () =>
    smoke("C", (f) => {
      f.open();
      for (const [dependencies, error] of [
        [{ build: ["test"], test: ["build"] }, /cycle|环/i],
        [{ test: ["unknown"] }, /unknown|未知|不存在/i],
      ] as const) {
        f.configure([0, 0, 0], { ...dependencies });
        for (const args of [
          ["doctor", f.s.work, "--json"],
          ["verify", "--task", f.id, "--repo", "service", "--mode", "all"],
        ]) {
          const result = f.call(...args);
          expect(result.code).not.toBe(0);
          expect(result.out + result.err).toMatch(error);
          expect(result.out + result.err).toMatch(/depends_on/);
        }
        expect(f.trace()).toEqual([]);
      }
      f.configure([0, 0, 0], { test: ["build"] });
      f.verify(0, stageIds);
    }),
  timeout,
);

test(
  "D: fail_fast stops at unwaived docs failure",
  () =>
    smoke("D", (f) => {
      f.configure([0, 19, 0], {}, true);
      f.open();
      const result = f.verify(1, ["build", "docs"]);
      expect(result.receipt.meta.stages.map((row: { exit_code: number }) => row.exit_code)).toEqual([0, 19]);
      expect(result.receipt.meta.blocked_stages ?? []).toEqual([]);
    }),
  timeout,
);

test(
  "E: child Guard requires separate worktree creation and merge or pull",
  () =>
    smoke("E", (f) => {
      f.ledger("open", "parent", "--title", "Parent fixture", "--endpoint", "local", "--depth", "targeted");
      f.s.env.FORGE_SESSION_ID = "fixture-child";
      f.ledger(
        "open",
        "child",
        "--title",
        "Child fixture",
        "--parent",
        "parent",
        "--endpoint",
        "local",
        "--depth",
        "targeted",
        "--repo",
        "service",
        "--branch",
        "feature/fixture",
        "--base",
        f.base,
      );
      f.git("switch", "-c", "feature/incoming");
      writeFileSync(join(f.repo, "incoming.txt"), "incoming\n");
      f.git("add", "incoming.txt");
      f.git("commit", "-m", "Incoming merge");
      const incoming = f.git("rev-parse", "HEAD");
      f.git("push", "origin", "feature/incoming");
      f.git("switch", "feature/fixture");
      const target = join(f.s.work, "detached");
      const refs = () => ({
        local: f.git("show-ref"),
        remote: f.s.git(f.bare, "show-ref"),
        worktrees: f.git("worktree", "list", "--porcelain"),
      });
      function decision(command: string) {
        const input = {
          cwd: f.repo,
          hook_event_name: "PreToolUse",
          session_id: "fixture-child",
          tool_name: "Bash",
          tool_input: { command },
        };
        const result = Bun.spawnSync([bootstrap, "guard"], {
          cwd: f.repo,
          env: f.s.env,
          stdin: Buffer.from(JSON.stringify(input)),
          timeout: 12_000,
        });
        const out = result.stdout.toString().trim();
        const err = result.stderr.toString();
        f.evidence.push({ command: ["./bin/forge", "guard"], input, code: result.exitCode, out, err });
        expect(result.exitCode, out + err).toBe(0);
        return out ? JSON.parse(out).hookSpecificOutput : undefined;
      }
      function allowed(command: string) {
        expect(decision(command), command).toBeUndefined();
        const result = f.s.run(["bash", "-c", command], f.repo);
        f.evidence.push({ command, ...result });
        expect(result.code, result.out + result.err).toBe(0);
      }
      const q = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      const create = `git worktree add --detach ${q(target)} ${f.head}`;
      const merge = `git -C ${q(target)} merge ${incoming}`;
      const pull = `git -C ${q(target)} pull --ff-only origin feature/incoming`;
      const before = refs();
      for (const command of [create + " && " + merge, create + " && " + pull, merge, pull]) {
        expect(decision(command)).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/尚未创建.*单独.*worktree.*单独.*合并或拉取/),
        });
        expect(existsSync(target)).toBe(false);
        expect(refs()).toEqual(before);
      }
      allowed(create);
      expect(f.s.git(target, "rev-parse", "HEAD").trim()).toBe(f.head);
      allowed(merge);
      expect(f.s.git(target, "rev-parse", "HEAD").trim()).toBe(incoming);
      expect(readFileSync(join(target, "incoming.txt"), "utf8")).toBe("incoming\n");
      f.git("switch", "feature/incoming");
      writeFileSync(join(f.repo, "pulled.txt"), "pulled\n");
      f.git("add", "pulled.txt");
      f.git("commit", "-m", "Incoming pull");
      const pulled = f.git("rev-parse", "HEAD");
      f.git("push", "origin", "feature/incoming");
      f.git("switch", "feature/fixture");
      allowed(pull);
      expect(f.s.git(target, "rev-parse", "HEAD").trim()).toBe(pulled);
      expect(readFileSync(join(target, "pulled.txt"), "utf8")).toBe("pulled\n");
      expect(f.git("rev-parse", "HEAD")).toBe(f.head);
      f.evidence.push({
        before,
        after: refs(),
        detached_head: pulled,
        merged_head: incoming,
        original_head: f.head,
      });
    }),
  timeout,
);
