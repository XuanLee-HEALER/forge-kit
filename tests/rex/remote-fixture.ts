import { expect } from "bun:test";
import { chmodSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { actionMock } from "./action-mock";
import { mainSession, setupWorkbench } from "./approval-fixture";
import { cli, type RexFixture } from "./fixture";

export function pending(f: RexFixture) {
  return JSON.parse(f.ok("rex", "pending", "--json", "--session", mainSession));
}

export function deliveryFixture(f: RexFixture, endpoint: string) {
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
  const liveBase = f.privateFile("../fixture-base.txt", base + "\n");
  const delay = join(f.root, "slow-pr");
  const ghLog = f.privateFile("../gh-calls.log", "");
  const gh = f.privateFile(
    "../bin/gh",
    `#!/bin/sh
printf '%s\\n' "$1:$2" >> "${ghLog}"
case "$1:$2" in
  pr:view) if [ -f "${delay}" ]; then exec sleep 12; fi; cat "${prState}";;
  api:--hostname) [ "$4" = repos/fixture/service/git/ref/heads/main ] && [ "$5" = --jq ] && [ "$6" = .object.sha ] && cat "${liveBase}";;
  pr:checks) cat "${checksState}";;
  pr:list) printf '%s\\n' '[]';;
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
  return { json, task, base, head, config, git, liveBase, delay, ghLog };
}

export function terminalFixture(f: RexFixture) {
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
  // The executable responds only with synthetic local terminal observations.
  writeFileSync(
    f.mock,
    `#!/bin/sh
case " $* " in
  *" list "*) echo '{"blocks":[{"block_id":"fixture-block","window_id":"fixture-window"}]}' ; exit 0;;
  *" rename "*) echo '{}' ; exit 0;;
esac
for method; do :; done
case "$method" in
${Object.entries(observations)
  .map(([method, value]) => `  ${method}) printf '%s\\n' '${JSON.stringify(value)}';;`)
  .join("\n")}
  *) exit 4;;
esac
`,
  );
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

export function item(f: RexFixture, id: string) {
  const selected = pending(f).pending.find((row: { id: string }) => row.id === id);
  expect(selected, id).toBeDefined();
  return selected;
}

export function expectDrift(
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
  writeFileSync(f.mock, '#!/bin/sh\nexec bun "$REX_MOCK_SCRIPT" "$@"\n');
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
