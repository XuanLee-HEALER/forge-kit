import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { actionMock } from "./action-mock";
import { mainSession, prompt, setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";

function pending(f: RexFixture) {
  return JSON.parse(f.ok("rex", "pending", "--json", "--session", mainSession));
}

function deliveryFixture(f: RexFixture, endpoint: string) {
  setupWorkbench(f);
  const repo = join(f.work, "service");
  mkdirSync(repo);
  const git = (...args: string[]) => f.git(repo, ...args).trim();
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  f.privateFile("service/value.js", "export const value = 1;\n");
  f.privateFile(
    "service/value.test.ts",
    'import {test,expect} from "bun:test"; test("value",()=>expect(1).toBe(1));',
  );
  git("add", "value.js", "value.test.ts");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  if (endpoint === "push") {
    const bare = join(f.root, "service.git");
    const cloned = f.run(["git", "clone", "--bare", repo, bare]);
    expect(cloned.code, cloned.err).toBe(0);
    git("remote", "add", "origin", bare);
  } else {
    git("remote", "add", "origin", "https://github.com/fixture/service.git");
  }
  git("switch", "-c", "feature");
  f.privateFile("service/value.js", "export const value = 2;\n");
  git("commit", "-am", "Change");
  const head = git("rev-parse", "HEAD");
  const pr = {
    url: "https://github.com/fixture/service/pull/1",
    state: "OPEN",
    headRefName: "feature",
    baseRefName: "main",
    headRefOid: head,
    baseRefOid: base,
    isCrossRepository: false,
    headRepository: { name: "service" },
    headRepositoryOwner: { login: "fixture" },
  };
  const prState = f.privateFile("../fixture-pr.json", JSON.stringify(pr));
  const checksState = f.privateFile("../fixture-checks.json", '[{"name":"fixture-ci","bucket":"pass"}]');
  const gh = f.privateFile(
    "../bin/gh",
    `#!/bin/sh
case "$2" in
  view) cat "${prState}";;
  checks) cat "${checksState}";;
  list) printf '%s\\n' '[]';;
  *) exit 1;;
esac
`,
  );
  chmodSync(gh, 0o755);
  const config = parse(f.read(".workbench/workbench.yaml"));
  config.extensions.verification = { stages: ["check"], required_evidence: [] };
  config.extensions.actions.check = {
    purpose: "verify",
    argv: [process.execPath, "test", "value.test.ts"],
    cwd: "service",
  };
  config.extensions.delivery = { endpoint };
  f.privateFile(".workbench/workbench.yaml", stringify(config));
  const json = (...args: string[]) => JSON.parse(f.ok(...args));
  const task = "fixture-release";
  json(
    "ledger",
    "open",
    "--id",
    task,
    "--title",
    "Release",
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--endpoint",
    endpoint,
    "--depth",
    "targeted",
  );
  f.privateFile(
    `.workbench/specs/${task}/scope.md`,
    "Fixture release scope.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  json("ledger", "freeze", task, "--lock-tests", "value.test.ts");
  json("verify", "--task", task, "--cwd", repo);
  const report = f.privateFile("review.md", "Independent fixture review.\n");
  json(
    "ledger",
    "review-record",
    task,
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--role",
    "quality",
    "--status",
    "pass",
    "--summary",
    "Reviewed",
    "--report",
    report,
    "--session-id",
    reviewSession("projection-review"),
  );
  return { json, task, base, head, config, repo, git, pr, prState, checksState };
}

function terminalFixture(f: RexFixture) {
  const json = (...args: string[]) => JSON.parse(f.ok(...args));
  const root = realpathSync(f.work);
  const pid = process.pid;
  const child = pid + 1_000_000;
  const ps = f.privateFile(
    "../bin/ps",
    `#!/bin/sh
codex_row='${pid} ${child} ${pid} ${pid} ttys999 S Sat Dec 26 00:01:00 2026 /fixture/codex'
child_row='${child} 1 ${child} ${pid} ttys999 S Sat Dec 26 00:01:00 2026 /bin/sh'
case "$*" in
  "-ww -axo pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=")
    printf '%s\\n' "$codex_row" "$child_row"; exit 0;;
esac
case "$3" in
  ${pid}) echo "$codex_row";;
  ${child}) echo "$child_row";;
  *) exit 1;;
esac
`,
  );
  chmodSync(ps, 0o755);
  f.env.REX_BLOCK = "fixture-block";
  const observations = {
    process: { child_pid: child, foreground_pid: pid },
    pwd: { cwd: root },
    input_mode: { mode: "terminal" },
    rex_session_id: "fixture-rex-session",
    origin: "palette",
  };
  f.setMock(`
    if (args.includes("list")) console.log(JSON.stringify({blocks:[{block_id:"fixture-block",window_id:"fixture-window"}]}));
    else if(args.includes("rename")) console.log("{}");
    else { const values=${JSON.stringify(observations)}; const method=args.at(-1); if (!(method in values)) process.exit(4); console.log(JSON.stringify(values[method])); }
  `);
  const started = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "SessionStart",
        source: "startup",
        cwd: f.work,
        session_id: mainSession,
      }),
    ),
  });
  expect(started.exitCode, started.stderr.toString()).toBe(0);
  const identity = json(
    "rex",
    "identity",
    "--block",
    "fixture-block",
    "--observations",
    JSON.stringify(observations),
  );
  expect(identity.session_id).toBe(mainSession);
  return (kind: string, id: string, fingerprint: string) =>
    f.call(
      "rex",
      "prepare-submit",
      "--identity",
      JSON.stringify(identity),
      "--observations",
      JSON.stringify(observations),
      "--kind",
      kind,
      "--id",
      id,
      "--action",
      "approve",
      "--fingerprint",
      fingerprint,
    );
}

function item(f: RexFixture, id: string) {
  const selected = pending(f).pending.find((row: { id: string }) => row.id === id);
  expect(selected, id).toBeDefined();
  return selected;
}

function expectDrift(
  f: RexFixture,
  id: string,
  kind: string,
  initial: ReturnType<typeof pending>,
  prepare: ReturnType<typeof terminalFixture>,
) {
  const before = snapshot(f.work);
  const drift = pending(f);
  expect(drift.pending.map((row: { id: string }) => row.id)).not.toContain(id);
  expect(drift.revocable.map((row: { id: string }) => row.id)).toContain(id);
  const selected = initial.pending.find((row: { id: string }) => row.id === id);
  const attempted = prepare(kind, id, selected.fingerprint);
  if (attempted.code === 0) expect(JSON.parse(attempted.out).status).not.toBe("prepared");
  const line = kind === "runbook" ? `批准 ${id}` : `快轨批准 ${id}`;
  f.install();
  const trace = actionMock(f, {
    action: "forge_approve",
    root: realpathSync(f.work),
    pending: initial,
    drift,
    failure: "drift",
    kind,
    id,
    operation: "approve",
    line,
    choices: [line, "confirm"],
  });
  expect(trace.result.status).not.toBe("submitted");
  expect(trace.writes).toEqual([]);
  expect(snapshot(f.work)).toEqual(before);
}

for (const scoped of [false, true]) {
  test(`T01-1/3 ordinary PR (${scoped ? "scoped" : "unscoped"}) checks and revision drift invalidate real pending approval`, () => {
    const f = rexFixture();
    try {
      const { json, task, git, head, pr, prState, checksState } = deliveryFixture(f, "pr");
      const rb = json(
        "ledger",
        "runbook",
        "create",
        "--task",
        task,
        "--title",
        "Ordinary PR",
        ...(scoped ? ["--repo", "service"] : []),
        "--pr",
        "service:1",
      ).runbook_id;
      const initial = pending(f);
      item(f, rb);
      const next = git("commit-tree", head + "^{tree}", "-p", head, "-m", "Remote followup");
      const prepare = terminalFixture(f);
      writeFileSync(prState, JSON.stringify({ ...pr, headRefOid: next }));
      expect(git("rev-parse", "HEAD")).toBe(head);
      expectDrift(f, rb, "runbook", initial, prepare);
      writeFileSync(prState, JSON.stringify(pr));
      item(f, rb);
      writeFileSync(prState, JSON.stringify({ ...pr, baseRefOid: next }));
      expectDrift(f, rb, "runbook", initial, terminalFixture(f));
      writeFileSync(prState, JSON.stringify(pr));
      item(f, rb);
      writeFileSync(checksState, '[{"name":"fixture-ci","bucket":"fail"}]');
      expectDrift(f, rb, "runbook", initial, terminalFixture(f));
    } finally {
      f.cleanup();
    }
  }, 90_000);
}

test("T01-1/3 batch locked test and local branch drift invalidate an actual pending approval", () => {
  const f = rexFixture();
  try {
    const { json, task, git } = deliveryFixture(f, "pr");
    json("ledger", "pr-sync", task, "--repo", "service", "--branch", "feature", "--pr", "1");
    json("ledger", "handoff", task);
    const release = json("ledger", "release", "create", "--tasks", task, "--title", "Batch").release_id;
    json("ledger", "release", "verify", release);
    const rb = json("ledger", "release", "runbook", release).runbook_id;
    const initial = pending(f);
    item(f, rb);
    const original = f.read("service/value.test.ts");
    f.privateFile("service/value.test.ts", original + "\n// Changed contract\n");
    expectDrift(f, rb, "runbook", initial, terminalFixture(f));
    f.privateFile("service/value.test.ts", original);
    item(f, rb);
    git("commit", "--allow-empty", "-m", "Followup");
    expectDrift(f, rb, "runbook", initial, terminalFixture(f));
  } finally {
    f.cleanup();
  }
}, 90_000);

function displayTarget(f: RexFixture, id: string, target: string, tier: string, operation: string) {
  const before = snapshot(f.work);
  const result = pending(f);
  const row = (operation === "approve" ? result.pending : result.revocable).find(
    (entry: { id: string }) => entry.id === id,
  );
  expect(row).toMatchObject({ target, scope: { policy_tier: tier } });
  const line = operation === "approve" ? `快轨批准 ${id}` : `快轨撤销 ${id}`;
  f.install();
  const trace = actionMock(f, {
    action: "forge_approve",
    root: realpathSync(f.work),
    pending: result,
    kind: "fast_track",
    id,
    operation,
    line,
    choices: [line, "confirm"],
  });
  const confirmation = trace.trace.filter((entry) => entry.kind === "pick")[1].value as { title: string };
  expect(confirmation.title).toContain(`Target: "${target}"`);
  expect(confirmation.title).toContain(`"policy_tier":"${tier}"`);
  expect(trace.result.status).toBe("submitted");
  expect(trace.writes).toEqual([{ block_id: "block-one", data: line + "\r", after_picks: 2 }]);
  expect(snapshot(f.work)).toEqual(before);
}

for (const witnessKind of ["runbook", "fast_track"]) {
  test(`T01-1/2/3/5 exact push ${witnessKind} discloses push and rejects checkout drift`, () => {
    const f = rexFixture();
    try {
      const { json, task, git } = deliveryFixture(f, "push");
      const rb = json(
        "ledger",
        "runbook",
        "create",
        "--task",
        task,
        "--title",
        "Push",
        "--exact",
        "--push",
        "service:main",
      ).runbook_id;
      const ft = json(
        "ledger",
        "fast-track",
        "prepare",
        task,
        "--to",
        "push",
        "--paths",
        "value.js",
        "--runbook",
        rb,
      ).envelope_id;
      displayTarget(f, ft, "push", "pr", "approve");
      displayTarget(f, ft, "push", "pr", "revoke");
      const initial = pending(f);
      const prepare = terminalFixture(f);
      const witnessId = witnessKind === "runbook" ? rb : ft;
      const prepared = prepare(witnessKind, witnessId, item(f, witnessId).fingerprint);
      expect(prepared.code, prepared.err + prepared.out).toBe(0);
      expect(JSON.parse(prepared.out).status).toBe("prepared");
      git("commit", "--allow-empty", "-m", "Followup");
      const before = snapshot(f.work);
      prompt(f, JSON.parse(prepared.out).line);
      expect(snapshot(f.work)).toEqual(before);
      expectDrift(f, rb, "runbook", initial, terminalFixture(f));
      expectDrift(f, ft, "fast_track", initial, terminalFixture(f));
      displayTarget(f, ft, "push", "pr", "revoke");
    } finally {
      f.cleanup();
    }
  }, 90_000);
}

test("T01-2 named endpoint remains the confirmation and revocation target even after definition drift", () => {
  const f = rexFixture();
  try {
    const { json, task, config } = deliveryFixture(f, "fixture-stage");
    config.extensions.delivery = { endpoint: "fixture-stage", stages: ["publish"] };
    config.extensions.actions.execute = { purpose: "deliver", argv: ["true"], inputs: [] };
    config.extensions.actions.observe = { purpose: "observe", argv: ["true", "observe"], inputs: [] };
    config.extensions.stages.publish = { action: "execute", observe: "observe" };
    f.privateFile(".workbench/workbench.yaml", stringify(config));
    const ft = json(
      "ledger",
      "fast-track",
      "prepare",
      task,
      "--to",
      "fixture-stage",
      "--paths",
      "value.js",
    ).envelope_id;
    displayTarget(f, ft, "fixture-stage", "prod", "approve");
    config.extensions.actions.execute.argv = ["false"];
    f.privateFile(".workbench/workbench.yaml", stringify(config));
    displayTarget(f, ft, "fixture-stage", "prod", "revoke");
  } finally {
    f.cleanup();
  }
}, 90_000);
