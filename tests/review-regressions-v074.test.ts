import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "./helpers/historical-kit";
import { readiness, ready, readyCandidate, record, showsWaiver, type Fixture, type Task } from "./helpers/v073-evidence";
import { refusal, success, withLifecycle } from "./helpers/v070-lifecycle";
import { releaseTag, timeout, withRunbook } from "./helpers/v074-runbook";
import { sandbox } from "./v05-sandbox";

const release = sandbox();
let candidate: string;
beforeAll(() => { candidate = releaseCLI(release); }, timeout);
afterAll(() => release.cleanup());

function withDiagnostics(run: (f: Fixture, stage: ReturnType<typeof diagnostics>) => void) {
  withLifecycle(candidate, f => {
    f.configure({endpoint: "push"});
    const output = join(f.s.root, "failure-report.txt");
    const path = ".workbench/workbench.yaml";
    const config = parse(f.s.read(path));
    config.extensions.actions.baseline.argv = [
      "bun", "-e", `process.stdout.write(await Bun.file(${JSON.stringify(output)}).text()); process.exit(19);`,
    ];
    f.s.privateFile(path, stringify(config));
    const task = f.open(f.initRepo("service"), "review-diagnostics", "push");
    task.review();
    expect(success(task.targeted()).ok).toBe(true);
    run(f, diagnostics(f, task, output));
  });
}

function diagnostics(f: Fixture, task: Task, output: string) {
  function verify(log: string, waiver?: string) {
    writeFileSync(output, log);
    const result = task.verify();
    expect(result.code, result.out + result.err).toBe(waiver ? 0 : 1);
    const {ok, results} = JSON.parse(result.out);
    expect(ok).toBe(Boolean(waiver));
    const receipt = task.evidence().filter(row => row.receipt.kind === "verify").at(-1)!;
    expect(receipt).toMatchObject({sha: task.repo.head(), receipt: {status: waiver ? "pass" : "fail"}});
    const displayed = results.find((row: {stage: string}) => row.stage === "baseline");
    const recorded = receipt.receipt.meta.stages.find((row: {stage: string}) => row.stage === "baseline");
    for (const stage of [displayed, recorded]) {
      expect(stage.exit_code).toBe(19);
      expect(stage.waiver_id).toBe(waiver);
    }
    expect(readFileSync(recorded.log_path, "utf8")).toBe(log);
    if (waiver) showsWaiver(ready(f, task), waiver, "baseline");
    else expect(readiness(f, task).missing.join("\n")).toMatch(/verif|完整验证|baseline/i);
  }
  function approve() {
    const {waiver_id: id} = f.ledger("waiver", "create", "--task", task.id, "--repo", task.repo.name,
      "--stage", "baseline", "--sha", task.repo.head(), "--reason", "Accept the observed fixture failure");
    f.approve(id);
    const listed = f.ledger("waiver", "list", "--task", task.id);
    expect(listed).toContainEqual(expect.objectContaining({waiver_id: id, status: "APPROVED"}));
    return id as string;
  }
  function advance() {
    const previous = task.repo.head();
    expect(f.bump(task.repo)).not.toBe(previous);
    task.review();
    expect(success(task.targeted()).ok).toBe(true);
    expect(task.evidence().at(-1)).toMatchObject({sha: task.repo.head(), receipt: {kind: "test", status: "pass"}});
  }
  return {verify, approve, advance};
}

const eslint = (groups: string[]) => groups.join("\n\n") + "\n\n✖ 2 problems (2 errors, 0 warnings)\n";
const lintA = "  3:7  error  Unexpected console statement  no-console";
const lintB = "  5:3  error  Unexpected 'debugger' statement  no-debugger";

test("a grouped diagnostic keeps its file identity when whole groups are reordered", () => withDiagnostics((_f, stage) => {
  const a = "/fixture/src/a.ts\n" + lintA;
  const b = "/fixture/src/b.ts\n" + lintB;
  stage.verify(eslint([a, b]));
  const approved = stage.approve();
  stage.verify(eslint([b, a]), approved);
  stage.verify(eslint(["/fixture/src/b.ts\n" + lintA + "\n" + lintB]));
  stage.verify(eslint([b, a]), approved);
}), timeout);

const bunFailure = (file: string) => `bun test v1.4.4\n\n${file}:\nerror: expect(received).toBe(expected)\n\nExpected: true\nReceived: false\n\n(fail) checkout > rejects expired receipt [0.24ms]\n`;
const bunSummary = "\n 0 pass\n 1 fail\nRan 1 test across 1 file. [2.00ms]\n";
const bunReport = bunFailure("tests/checkout.test.ts");

for (const reports of [
  {label: "generic", complete: "ERROR: checkout validation failed\nERROR: invoice validation failed\n",
    incomplete: "ERROR: checkout validation failed\n[output truncated]\n"},
  {label: "Bun", complete: bunReport + bunSummary, incomplete: bunReport + "[output truncated]\n"},
]) {
  test(`an explicit ${reports.label} truncation marker invalidates the failure comparison without a terminal report`, () =>
    withDiagnostics((f, stage) => {
      stage.verify(reports.complete);
      const prior = stage.approve();
      stage.verify(reports.complete, prior);
      stage.verify(reports.incomplete);
      f.ledger("waiver", "revoke", prior);

      const strict = stage.approve();
      expect(strict).not.toBe(prior);
      stage.verify(reports.incomplete, strict);
      stage.advance();
      stage.verify(reports.incomplete);
    }), timeout);
}

test("a complete Bun diagnostic in a path containing spaces remains comparable across HEAD changes", () =>
  withDiagnostics((_f, stage) => {
    const original = bunFailure("tests/order history/checkout flow.test.ts") + bunSummary;
    stage.verify(original);
    const prior = stage.approve();
    stage.verify(original, prior);
    stage.advance();
    stage.verify(original, prior);
    stage.verify(bunFailure("tests/order history/return flow.test.ts") + bunSummary);
  }), timeout);

test("after revoking a deferred tag, a fresh fixed SHA approval can publish the same tag name", () =>
  withRunbook(candidate, r => {
    const pr = r.makePull(71);
    const deferred = r.book([pr], ...r.afterTag);
    r.approve(deferred.runbook_id);
    r.execute(r.mergeCommand(pr));
    expect(r.pull(pr.number).state).toBe("MERGED");
    const target = r.currentMain();
    expect(target).not.toBe(pr.head);
    r.tag(target);
    r.f.ledger("runbook", "revoke", deferred.runbook_id);
    expect(r.show(deferred.runbook_id).status).toBe("REVOKED");
    r.deny(r.tagCommand());
    expect(r.beforeRemote()).toBe("");

    pr.task.detach(pr.repo);
    pr.task.attach(r.service.repo);
    readyCandidate(r.f, pr.task, r.service.repo);
    record(r.f, pr.task, "staging", "pass", r.service.repo);
    const fixed = success(r.create("--task", pr.task.id, "--tag", `service:${releaseTag}:${target}`));
    expect(fixed.runbook_id).not.toBe(deferred.runbook_id);
    r.approve(fixed.runbook_id);
    r.tag(pr.head);
    r.deny(r.tagCommand());
    expect(r.beforeRemote()).toBe("");

    r.tag(target);
    r.offlinePlatform(() => r.execute(r.tagCommand()));
    expect(r.beforeRemote()).toBe(target);
    expect(r.show(deferred.runbook_id).status).toBe("REVOKED");
    expect(r.show(fixed.runbook_id).status).toBe("APPROVED");
  }), timeout);

test("a registered preview tag is blocked while its approval lookup is unavailable", () =>
  withRunbook(candidate, r => {
    const pr = r.makePull(72);
    const name = "preview-contract";
    expect(name).not.toMatch(/^release-/);
    const book = r.book([pr], "--tag", `service:${name}:after-merge`);
    const push = r.tagCommand(name);
    r.tag(pr.head, name);
    r.deny(push);
    expect(r.beforeRemote(r.service, name)).toBe("");

    r.approve(book.runbook_id);
    r.execute(r.mergeCommand(pr));
    const target = r.currentMain();
    r.tag(target, name);
    r.unavailableLedger(() => {
      r.deny(push);
      expect(r.beforeRemote(r.service, name)).toBe("");
    });
    expect(r.show(book.runbook_id).status).toBe("APPROVED");
    r.offlinePlatform(() => r.execute(push));
    expect(r.beforeRemote(r.service, name)).toBe(target);
  }), timeout);

test("ordinary runbook creation rejects a PR whose head moves during required CI lookup", () =>
  withRunbook(candidate, r => {
    const a = r.makePull(73);
    const b = r.makePull(74);
    r.book([a, b]);
    const past = r.list();
    const next = b.repo.git("commit-tree", b.head + "^{tree}", "-p", b.head, "-m", "Advance hosted PR");
    expect(next).not.toBe(b.head);
    expect(b.repo.head()).toBe(b.head);

    const gh = join(r.s.bin, "gh");
    const original = join(r.s.bin, "fixture-gh");
    const changed = join(r.s.root, "head-changed-during-checks");
    const state = join(r.s.root, "platform", b.number + ".json");
    renameSync(gh, original);
    writeFileSync(gh, `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const changed = ${JSON.stringify(changed)};
if (args[0] === "pr" && args[1] === "checks" && args[2]?.split("/").at(-1) === ${JSON.stringify(String(b.number))} && !existsSync(changed)) {
  const pr = JSON.parse(readFileSync(state, "utf8"));
  writeFileSync(state, JSON.stringify({...pr, headRefOid: ${JSON.stringify(next)}}));
  writeFileSync(changed, pr.headRefOid);
}
const result = Bun.spawnSync([${JSON.stringify(original)}, ...args]);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.exitCode ?? 1);
`, {mode: 0o755});

    refusal(r.create(...r.flags([a, b])), /head|change|stale|漂移|版本/i);
    expect(existsSync(changed)).toBe(true);
    expect(readFileSync(changed, "utf8")).toBe(b.head);
    expect(r.pull(b.number).headRefOid).toBe(next);
    expect(b.repo.head()).toBe(b.head);
    expect(r.list()).toEqual(past);

    r.patchPull(b.number, {headRefOid: b.head});
    const recovered = r.book([a, b]);
    expect(r.show(recovered.runbook_id).task_ids).toEqual([a.task.id, b.task.id]);
  }), timeout);
