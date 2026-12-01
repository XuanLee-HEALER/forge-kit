import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { refusal, success, withLifecycle } from "../helpers/v070-lifecycle";
import { sandbox } from "../v05-sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => { candidate = releaseCLI(bundle); });
afterAll(() => bundle.cleanup());

type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Task = ReturnType<Fixture["open"]>;
const rawResults = [{stage: "compile", exit_code: 0}, {stage: "baseline", exit_code: 19}];
function waiver(f: Fixture, t: Task) {
  const created = f.ledger("waiver", "create", "--task", t.id, "--repo", t.repo.name,
    "--sha", t.repo.head(), "--stage", "baseline", "--reason", "Persistent failure in fixture baseline");
  expect(created).toMatchObject({
    status: "PENDING", head: t.repo.head(), stage_id: "baseline", task_id: t.id, repo: t.repo.name,
  });
  expect(created.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  return created.waiver_id as string;
}
function waiverStatus(f: Fixture, t: Task, id: string, status: string) {
  expect(f.ledger("waiver", "list", "--task", t.id)).toEqual([
    expect.objectContaining({waiver_id: id, head: t.repo.head(), status}),
  ]);
}
function readiness(f: Fixture, t: Task) {
  const result = f.call("ledger", "readiness", t.id, "--repo", t.repo.name, "--json");
  expect(result.out, result.err).not.toBe("");
  const view = JSON.parse(result.out);
  expect(result.code).toBe(view.ready ? 0 : 1);
  expect(view).toMatchObject({
    task_id: t.id,
    bindings: [{repo: t.repo.name, branch: t.repo.branch, head: t.repo.head()}],
  });
  return view;
}
function rawFailure(t: Task) {
  const result = t.verify();
  refusal(result, /baseline/i);
  expect(JSON.parse(result.out)).toMatchObject({ok: false, results: rawResults});
}

test("ledger readiness distinguishes approved baseline continuation from complete verification", () => withLifecycle(candidate, f => {
  const t = f.open(f.initRepo("service"), "public-readiness");
  t.review();
  rawFailure(t);
  const id = waiver(f, t);
  waiverStatus(f, t, id, "PENDING");
  const first = readiness(f, t);
  expect(first.ready).toBe(false);
  expect(JSON.stringify(first.missing)).toMatch(/verification|baseline|verify/i);

  f.approve(id);
  waiverStatus(f, t, id, "APPROVED");
  const directed = t.targeted();
  expect(directed.code, directed.out + directed.err).toBe(0);
  const beforeContinuation = readiness(f, t);
  expect(beforeContinuation.ready).toBe(false);
  expect(JSON.stringify(beforeContinuation.missing)).toMatch(/integration/i);
  expect(t.status().task.status).toBe("OPEN");

  const before = f.trace().length;
  const continued = JSON.parse(t.verify().out);
  expect(continued.results).toMatchObject([...rawResults, {stage: "integration", exit_code: 0}]);
  expect(JSON.stringify(continued.results[1])).toContain(id);
  expect(f.trace().slice(before)).toEqual(["compile:0", "baseline:19", "integration:0"]);
  const complete = readiness(f, t);
  expect(complete).toMatchObject({ready: true, missing: []});
  expect(JSON.stringify(complete.baseline_waivers)).toContain(id);
  expect(success(t.close()).task.status).toBe("CLOSED");
}), 30_000);

test("revoking a waiver while baseline executes prevents the integration stage from starting", () => withLifecycle(candidate, f => {
  const configFile = join(f.s.work, ".workbench/workbench.yaml");
  const config = parse(readFileSync(configFile, "utf8"));
  const flag = join(f.s.root, "revoke-waiver-id");
  const witnessed = join(f.s.root, "revoke-witness");
  const argv = config.extensions.actions.baseline.argv;
  argv[2] = `
    const idFile = Bun.file(${JSON.stringify(flag)});
    if (await idFile.exists()) {
      const id = await idFile.text();
      const revoked = Bun.spawnSync([${JSON.stringify(f.s.forge)}, "ledger", "waiver", "revoke", id],
        {cwd: ${JSON.stringify(f.s.work)}});
      if (revoked.exitCode !== 0) throw Error(revoked.stderr.toString());
      await Bun.write(${JSON.stringify(witnessed)}, revoked.stdout);
    }
    ${argv[2]}
  `;
  writeFileSync(configFile, stringify(config));
  const t = f.open(f.initRepo("service"), "revoked-in-baseline");
  t.review();
  rawFailure(t);
  const id = waiver(f, t);
  f.approve(id);
  waiverStatus(f, t, id, "APPROVED");
  const directed = t.targeted();
  expect(directed.code, directed.out + directed.err).toBe(0);

  writeFileSync(flag, id);
  const before = f.trace().length;
  rawFailure(t);
  expect(readFileSync(witnessed, "utf8")).toContain(id);
  expect(f.trace().slice(before)).toEqual(["compile:0", "baseline:19"]);
  waiverStatus(f, t, id, "REVOKED");
  expect(readiness(f, t).ready).toBe(false);
  refusal(t.close(), /verify|baseline|verification/i);
  expect(t.status().task.status).toBe("OPEN");
}), 30_000);

test("ordinary tag and PR runbooks preserve established entry points without declared CI checks", () => withLifecycle(candidate, f => {
  f.configure({passes: true, endpoint: "pr"});
  const repo = f.initRepo("service");
  const t = f.open(f.checkout(repo, "fixture-feature", repo.head()), "ordinary-runbooks", "pr");
  t.review();
  expect(success(t.verify()).ok).toBe(true);
  const ordinary = f.ledger("runbook", "create", "--task", t.id, "--title", "Ordinary fixture tag",
    "--tag", `${repo.name}:fixture-docs:${t.repo.head()}`);
  expect(ordinary).toMatchObject({task_id: t.id, status: "PENDING"});
  expect(ordinary.actions.tags).toMatchObject([{repo: repo.name, tag: "fixture-docs", sha: t.repo.head()}]);

  const mocked = {
    number: 1, url: "https://github.com/fixture/service/pull/1", state: "OPEN",
    headRefName: t.repo.branch, headRefOid: t.repo.head(), baseRefName: "main", baseRefOid: repo.base,
    isCrossRepository: false, headRepository: {name: "service"}, headRepositoryOwner: {login: "fixture"},
    mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [],
  };
  const checkState = join(f.s.root, "mocked-check-state");
  writeFileSync(checkState, "empty");
  writeFileSync(join(f.s.bin, "gh"), `#!/usr/bin/env bun
const [group, command] = process.argv.slice(2);
const state = await Bun.file(${JSON.stringify(checkState)}).text();
if (group === "pr" && command === "view") {
  const pr = ${JSON.stringify(mocked)};
  if (state === "optional") pr.statusCheckRollup = [{__typename: "CheckRun", name: "optional", status: "COMPLETED", conclusion: "SUCCESS"}];
  console.log(JSON.stringify(pr));
}
else if (group === "pr" && command === "checks") {
  if (state === "json-empty") {
    console.log("[]");
    process.exit(0);
  }
  console.error({
    empty: "no checks reported on the 'fixture-feature' branch",
    optional: "no required checks reported on the 'fixture-feature' branch",
    unavailable: "HTTP 503 while retrieving checks",
  }[state]);
  process.exit(1);
}
else process.exit(1);
`, {mode: 0o755});
  t.repo.git("remote", "set-url", "origin", "https://github.com/fixture/service.git");
  t.repo.git("remote", "set-url", "--push", "origin", f.bare);
  for (const state of ["empty", "optional", "json-empty"]) {
    writeFileSync(checkState, state);
    const pending = f.ledger("runbook", "create", "--task", t.id, "--title", "Ordinary fixture PR " + state, "--pr", "service:1");
    expect(pending).toMatchObject({task_id: t.id, status: "PENDING"});
    expect(pending.actions.prs).toHaveLength(1);
  }
  const books = f.ledger("runbook", "list");
  writeFileSync(checkState, "empty");
  refusal(f.call("ledger", "runbook", "create", "--task", t.id, "--title", "Exact fixture PR", "--exact", "--pr", "service:1"),
    /required CI checks/i);
  expect(f.ledger("runbook", "list")).toEqual(books);
  writeFileSync(checkState, "unavailable");
  refusal(f.call("ledger", "runbook", "create", "--task", t.id, "--title", "Unobservable fixture PR", "--pr", "service:1"),
    /CI checks unavailable|HTTP 503/i);
  expect(f.ledger("runbook", "list")).toEqual(books);
  expect(f.s.git(f.bare, "rev-parse", "refs/heads/main").trim()).toBe(repo.base);
}), 30_000);

test("an exact production deployment stage requires the production endpoint even without a tag", () => withLifecycle(candidate, f => {
  f.configure({passes: true});
  const configFile = join(f.s.work, ".workbench/workbench.yaml");
  const config = parse(readFileSync(configFile, "utf8"));
  const reached = join(f.s.root, "deployment-executed");
  config.extensions.actions.rollout = {purpose: "deliver", argv: ["bun", "-e",
    `await Bun.write(${JSON.stringify(reached)}, "unexpected deployment")`]};
  config.extensions.actions.observeRollout = {purpose: "observe", argv: ["bun", "-e",
    'console.log(JSON.stringify({state: "absent"}));']};
  config.extensions.stages.rollout = {action: "rollout", observe: "observeRollout"};
  config.extensions.delivery = {endpoint: "prod", stages: ["rollout"]};
  writeFileSync(configFile, stringify(config));
  const t = f.open(f.initRepo("service"), "local-with-deploy-stage");
  t.review();
  expect(success(t.verify()).ok).toBe(true);
  const original = f.ledger("runbook", "list");
  const before = t.events();
  refusal(f.call("ledger", "runbook", "create", "--task", t.id, "--title", "Deploy without tag", "--exact", "--stage", "rollout"),
    /endpoint prod.*endpoint local|forge ledger retarget.*--endpoint prod/i);
  expect(f.ledger("runbook", "list")).toEqual(original);
  expect(t.events()).toEqual(before);
  expect(existsSync(reached)).toBe(false);
}), 30_000);
