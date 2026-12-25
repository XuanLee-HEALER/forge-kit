import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { actionMock } from "./action-mock";
import { approvalFixture, mainSession, prompt, setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";

function pending(f: RexFixture) {
  return JSON.parse(f.ok("rex", "pending", "--json", "--session", mainSession));
}

test("T01-1/3 real SQL and frozen specification drift remove approval candidates before submission", () => {
  const base = rexFixture();
  try {
    const f = approvalFixture(base);
    const sql = f.privateFile("fixture.sql", "SELECT 1;");
    const rb = f.json(
      "ledger",
      "runbook",
      "create",
      "--title",
      "SQL",
      "--sql",
      "fixture.invalid:" + sql,
    ).runbook_id;
    const ft = f.fastTrack();
    const before = snapshot(f.work);
    const initial = pending(f);
    expect(initial.pending.map((item: { id: string }) => item.id)).toContain(rb);
    expect(initial.pending.map((item: { id: string }) => item.id)).toContain(ft);
    writeFileSync(sql, "SELECT 2;");
    const specName = `.workbench/specs/${f.task}/scope.md`;
    const originalSpec = f.read(specName);
    f.privateFile(specName, originalSpec + "\nChanged fixture scope.\n");
    const drift = pending(f);
    for (const [kind, id, line] of [
      ["runbook", rb, `批准 ${rb}`],
      ["fast_track", ft, `快轨批准 ${ft}`],
    ]) {
      expect(drift.pending.map((item: { id: string }) => item.id)).not.toContain(id);
      expect(drift.revocable.map((item: { id: string }) => item.id)).toContain(id);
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
    }
    expect(snapshot(f.work)).toEqual(before);
    writeFileSync(sql, "SELECT 1;");
    f.privateFile(specName, originalSpec);
    const recovered = pending(f);
    for (const id of [rb, ft]) expect(recovered.pending.map((item: { id: string }) => item.id)).toContain(id);
    const policy = ".workbench/ship-policy.yaml";
    f.privateFile(policy, f.read(policy).replace("max_files_changed: 25", "max_files_changed: 24"));
    expect(pending(f).pending.map((item: { id: string }) => item.id)).not.toContain(ft);
    expect(snapshot(f.work)).toEqual(before);
  } finally {
    base.cleanup();
  }
}, 90_000);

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
  git("remote", "add", "origin", "https://github.com/fixture/service.git");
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
  const gh = f.privateFile(
    "../bin/gh",
    `#!/bin/sh
case "$2" in
  view) printf '%s\\n' '${JSON.stringify(pr)}';;
  checks) printf '%s\\n' '[{"name":"fixture-ci","bucket":"pass"}]';;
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
  json("ledger", "freeze", task);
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
  return { json, task, base, head, config, repo };
}

test("T01-1/5 a verified release identifies its task and native approval survives reinspection", () => {
  const f = rexFixture();
  try {
    const { json, task } = deliveryFixture(f, "pr");
    json("ledger", "pr-sync", task, "--repo", "service", "--branch", "feature", "--pr", "1");
    json("ledger", "handoff", task);
    const release = json("ledger", "release", "create", "--tasks", task, "--title", "Batch").release_id;
    json("ledger", "release", "verify", release);
    const rb = json("ledger", "release", "runbook", release).runbook_id;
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
    const before = snapshot(f.work);
    const selected = pending(f).pending.find((item: { id: string }) => item.id === rb);
    expect(selected.task_ids).toEqual([task]);
    const submitted = json(
      "rex",
      "prepare-submit",
      "--identity",
      JSON.stringify(identity),
      "--observations",
      JSON.stringify(observations),
      "--kind",
      "runbook",
      "--id",
      rb,
      "--action",
      "approve",
      "--fingerprint",
      selected.fingerprint,
    );
    expect(submitted).toMatchObject({ status: "prepared", line: `批准 ${rb}` });
    expect(snapshot(f.work)).toEqual(before);
    prompt(f, submitted.line);
    expect(json("ledger", "runbook", "show", rb)).toMatchObject({
      status: "APPROVED",
      approved_session_id: mainSession,
    });
  } finally {
    f.cleanup();
  }
}, 90_000);

test("T01-2 linked fast track discloses stage order, approval impact and the earlier expiry without displaying option values", () => {
  const f = rexFixture();
  try {
    const { json, task, config } = deliveryFixture(f, "prod");
    const executeSecret = "fixture-execute-value";
    const observeSecret = "fixture-observe-value";
    config.extensions.delivery = { endpoint: "prod", stages: ["publish", "observe-result"] };
    config.extensions.actions = {
      ...config.extensions.actions,
      execute: { purpose: "deliver", argv: ["true", "--password", executeSecret], inputs: [] },
      observe: { purpose: "observe", argv: ["true", "--token", observeSecret], inputs: [] },
    };
    config.extensions.stages = {
      ...config.extensions.stages,
      publish: { action: "execute", observe: "observe" },
      "observe-result": { action: "execute", observe: "observe" },
    };
    f.privateFile(".workbench/workbench.yaml", stringify(config));
    const front = json(
      "ledger",
      "fast-track",
      "prepare",
      task,
      "--to",
      "prod",
      "--paths",
      "value.js",
    ).envelope_id;
    const rb = json(
      "ledger",
      "runbook",
      "create",
      "--title",
      "Synthetic delivery",
      "--task",
      task,
      "--exact",
      "--stage",
      "publish",
      "--stage",
      "observe-result",
    ).runbook_id;
    const linked = () =>
      json("ledger", "fast-track", "prepare", task, "--to", "prod", "--paths", "value.js", "--runbook", rb)
        .envelope_id;
    const ft = linked();
    const before = snapshot(f.work);
    const result = pending(f);
    for (const id of [front, rb, ft]) {
      const item = result.pending.find((entry: { id: string }) => entry.id === id);
      expect(item).toBeDefined();
      const display = JSON.stringify(item);
      expect(display).toContain("publish");
      expect(display).toContain("observe-result");
      expect(display).not.toContain(executeSecret);
      expect(display).not.toContain(observeSecret);
    }
    expect(
      JSON.stringify(result.pending.find((entry: { id: string }) => entry.id === front).summary.stages),
    ).toMatch(/publish.*observe-result/);
    expect(JSON.stringify(result.pending.find((entry: { id: string }) => entry.id === ft).impact)).toMatch(
      /approv.*runbook/i,
    );
    f.install();
    const trace = actionMock(f, {
      action: "forge_approve",
      root: realpathSync(f.work),
      pending: result,
      kind: "fast_track",
      id: ft,
      operation: "approve",
      line: `快轨批准 ${ft}`,
      choices: [`快轨批准 ${ft}`, "confirm"],
    });
    expect(trace.result.status).toBe("submitted");
    const confirmation = JSON.stringify(trace.trace.filter((entry) => entry.kind === "pick"));
    expect(confirmation).toContain("publish");
    expect(confirmation).not.toContain(executeSecret);
    expect(confirmation).not.toContain(observeSecret);
    const plain = f.ok("rex", "pending");
    expect(plain).not.toContain(executeSecret);
    expect(plain).not.toContain(observeSecret);
    expect(snapshot(f.work)).toEqual(before);
    prompt(f, `批准 ${rb}`);
    const book = json("ledger", "runbook", "show", rb);
    expect(book.status).toBe("APPROVED");
    const approvedLink = ft;
    const approved = pending(f).pending.find((entry: { id: string }) => entry.id === approvedLink);
    expect(approved.timing.linked_runbook_expires_at).toBe(book.expires_at);
    expect(JSON.stringify(approved.timing)).toMatch(/earlier|min/i);
    prompt(f, `快轨批准 ${approvedLink}`);
    const active = json("ledger", "fast-track", "status", approvedLink);
    expect(active).toEqual([
      expect.objectContaining({ envelope_id: approvedLink, status: "ACTIVE", expires_at: book.expires_at }),
    ]);
  } finally {
    f.cleanup();
  }
}, 90_000);
