import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import {
  approveWaiver, configure as requireEvidence, gaps, readiness, ready, showsWaiver, type Fixture, type Repo, type Task,
} from "./helpers/v073-evidence";
import { success, withLifecycle } from "./helpers/v070-lifecycle";
import { sandbox } from "./v05-sandbox";

const bundle = sandbox();
let candidate: string;
let v073: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
  v073 = join(historicalKit(bundle, "0.7.3"), "bin/forge");
}, 60_000);
afterAll(() => bundle.cleanup());

const timeout = 60_000;
const configPath = ".workbench/workbench.yaml";
const reason = "The observed fixture failures can be accepted temporarily";

function fixture(f: Fixture) {
  f.configure({endpoint: "push"});
  const input = join(f.s.root, "stage-input.json");
  const invocations = join(f.s.root, "stage-invocations.log");
  const program = `
    import { appendFileSync, readFileSync } from "node:fs";
    const { output, code, terminate } = JSON.parse(readFileSync(${JSON.stringify(input)}, "utf8"));
    appendFileSync(${JSON.stringify(invocations)}, "stage executed\\n");
    process.stdout.write(output);
    if (terminate) process.kill(process.pid, "SIGTERM");
    else process.exit(code);
  `;
  const original = parse(f.s.read(configPath));
  function configure(change: {stage?: string; policy?: boolean; environment?: string; command?: string[]} = {}) {
    const config = structuredClone(original);
    config.extensions.actions.baseline.argv = change.command ?? ["bun", "-e", program + (change.policy ? "\n// policy changed" : "")];
    if (change.environment) config.extensions.verification.environment = change.environment;
    if (change.stage) {
      config.extensions.stages[change.stage] = config.extensions.stages.baseline;
      config.extensions.verification.stages = ["compile", change.stage, "integration"];
    }
    f.s.privateFile(configPath, stringify(config));
  }
  configure();
  function output(output: string, code = 19, terminate = false) {
    writeFileSync(input, JSON.stringify({output, code, terminate}));
  }
  const runs = () => readFileSync(invocations, "utf8").trim().split("\n").length;
  return { configure, output, runs };
}

function create(f: Fixture, task: Task, repo = task.repo, stage = "baseline") {
  return f.call("ledger", "waiver", "create", "--task", task.id, "--repo", repo.name,
    "--sha", repo.head(), "--stage", stage, "--reason", reason);
}

function listed(f: Fixture, task: Task) {
  return f.ledger("waiver", "list", "--task", task.id) as {
    waiver_id: string; status: string; approval_seq?: number;
  }[];
}

function approve(f: Fixture, task: Task, repo = task.repo, stage = "baseline") {
  const created = success(create(f, task, repo, stage));
  expect(created.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  expect(created).toMatchObject({status: "PENDING", repo: repo.name, branch: repo.branch,
    head: repo.head(), freeze_seq: task.status().spec.freeze_seq});
  f.approve(created.waiver_id);
  expect(listed(f, task)).toContainEqual(expect.objectContaining({
    status: "APPROVED", waiver_id: created.waiver_id, approval_seq: expect.any(Number),
  }));
  return created.waiver_id as string;
}

function targeted(task: Task, repo = task.repo) {
  expect(success(task.targeted(repo)).ok).toBe(true);
  const receipt = task.evidence().at(-1)!;
  expect(receipt).toMatchObject({repo: repo.name, branch: repo.branch, sha: repo.head(),
    receipt: {kind: "test", source: "tool", status: "pass", meta: {freeze_seq: task.status().spec.freeze_seq}}});
  return receipt;
}

function full(task: Task, {repo = task.repo, stage = "baseline", exit = 19, waiver}: {
  repo?: Repo; stage?: string; exit?: number; waiver?: string;
} = {}) {
  const passed = !!waiver || exit === 0;
  const before = task.evidence().at(-1)?.seq ?? 0;
  const run = task.verify(repo);
  expect(run.code, run.out + run.err).toBe(passed ? 0 : 1);
  const summary = JSON.parse(run.out);
  expect(summary).toMatchObject({ok: passed, head: repo.head()});
  expect(summary.reused).not.toBe(true);
  const receipt = task.evidence().filter(event => event.repo === repo.name && event.receipt.kind === "verify").at(-1)!;
  expect(receipt.seq).toBeGreaterThan(before);
  expect(receipt).toMatchObject({sha: repo.head(), branch: repo.branch, receipt: {
    status: passed ? "pass" : "fail", meta: {freeze_seq: task.status().spec.freeze_seq},
  }});
  const expected = {stage, exit_code: exit, ...(waiver ? {waiver_id: waiver} : {})};
  for (const rows of [summary.results, receipt.receipt.meta.stages]) {
    expect(rows.find((item: {stage: string}) => item.stage === stage)).toMatchObject(expected);
    const ids = rows.flatMap((item: {waiver_id?: string}) => item.waiver_id ? [item.waiver_id] : []);
    expect(ids).toEqual(waiver ? [waiver] : []);
  }
  if (passed) expect(receipt.receipt.meta.stages.at(-1)).toMatchObject({stage: "integration", exit_code: 0});
  return receipt.receipt.meta.stages.find((item: {stage: string}) => item.stage === stage);
}

function blocked(f: Fixture, task: Task, repo = task.repo, waiver?: string) {
  const result = readiness(f, task, repo);
  expect(result.ready, JSON.stringify(result)).toBe(false);
  expect(result.missing.join("\n")).toMatch(/verif|完整验证|验证|targeted|baseline/i);
  if (waiver) expect(JSON.stringify(result)).not.toContain(waiver);
  return result;
}

const cases = {
  Go: {
    item: (name: string) => `--- FAIL: TestVerySame (0.00s)\n    sample_test.go:16: expected true\nFAIL\nFAIL\texample.invalid/${name}\t0.001s\n`,
    render: (items: string[]) => items.join(""),
  },
  Bun: {
    item: (name: string) => `tests/${name}.test.ts:\nerror: expect(received).toBe(expected)\n\nExpected: true\nReceived: false\n\n(fail) same suite > same check [0.24ms]\n`,
    render: (items: string[]) => `bun test v1.3.0\n${items.join("\n")}\n 0 pass\n ${items.length} fail\nRan ${items.length} tests across ${items.length} files. [10.00ms]\n`,
  },
  Vitest: {
    item: (name: string) => ` FAIL  tests/${name}.test.ts > same suite > same check\nAssertionError: expected false to be true\n`,
    render: (items: string[]) => {
      const failed = new Set(items).size;
      return ` RUN  v3.2.0 /fixture\n\n${items.join("\n")}\n Test Files  ${failed} failed (${failed})\n      Tests  ${failed} failed (${failed})\n`;
    },
  },
  TypeScript: {
    item: (name: string) => name === "alpha" ? "fixture.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.\n" :
      name === "beta" ? "fixture.ts(9,2): error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.\n" :
      "fixture.ts(12,8): error TS2304: Cannot find name 'missing'.\n",
    render: (items: string[]) => items.join(""),
  },
  "generic diagnostics": {
    item: (name: string) => `ERROR: Cannot validate the ${name} contract\n`,
    render: (items: string[]) => items.join(""),
  },
};

const generic = (names: string[]) => cases["generic diagnostics"].render(names.map(cases["generic diagnostics"].item));

for (const [tool, {item, render}] of Object.entries(cases)) {
  test(`W1 ${tool} tracks distinct diagnoses through reorder, subset, new failure, and recovery`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const task = f.open(f.initRepo("service"), "diagnostic-fingerprints", "push");
    const diagnose = (...names: string[]) => control.output(render(names.map(item)));
    task.review();
    targeted(task);
    diagnose("alpha", "beta");
    full(task);
    const waiver = approve(f, task);

    diagnose("beta", "alpha", "beta");
    full(task, {waiver});
    showsWaiver(ready(f, task), waiver, "baseline");
    diagnose("alpha");
    full(task, {waiver});
    showsWaiver(ready(f, task), waiver, "baseline");

    const head = task.repo.head();
    diagnose("alpha", "gamma");
    full(task);
    expect(task.repo.head()).toBe(head);
    blocked(f, task, task.repo, waiver);
    control.output("Fixture validation passed\n", 0);
    full(task, {exit: 0});
    expect(JSON.stringify(ready(f, task))).not.toContain(waiver);
    expect(control.runs()).toBe(5);
  }), timeout);
}

for (const shift of ["head", "freeze", "both"] as const) {
  test(`W2 current test evidence permits waiver reuse after changing ${shift}`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const task = f.open(f.initRepo("service"), "waiver-next-iteration", "push");
    task.review();
    const originalTest = targeted(task);
    control.output(generic(["alpha", "beta"]));
    full(task);
    const waiver = approve(f, task);
    control.output(generic(["alpha"]));
    full(task, {waiver});
    showsWaiver(ready(f, task), waiver, "baseline");

    const {sha, receipt} = originalTest;
    if (shift !== "freeze") f.bump(task.repo);
    if (shift !== "head") task.amend();
    expect(task.repo.head() === sha).toBe(shift === "freeze");
    expect(task.status().spec.freeze_seq === receipt.meta.freeze_seq).toBe(shift === "head");
    task.review();
    if (shift !== "head") {
      expect(task.evidence().filter(event => event.receipt.kind === "test")).toEqual([originalTest]);
      full(task);
      blocked(f, task, task.repo, waiver);
    }
    targeted(task);
    full(task, {waiver});
    showsWaiver(ready(f, task), waiver, "baseline");
    if (shift === "both") {
      f.ledger("waiver", "revoke", waiver);
      expect(listed(f, task)).toContainEqual(expect.objectContaining({waiver_id: waiver, status: "REVOKED",
        approval_seq: expect.any(Number)}));
      blocked(f, task);
      full(task);
      blocked(f, task, task.repo, waiver);
      const replacement = approve(f, task);
      expect(replacement).not.toBe(waiver);
      full(task, {waiver: replacement});
      showsWaiver(ready(f, task), replacement, "baseline");
    }
  }), timeout);
}

test("W3 a Bun failure summary with missing diagnosis details cannot reuse an approval", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "truncated-diagnostic", "push");
  task.review();
  targeted(task);
  const complete = cases.Bun.render(["alpha", "beta"].map(cases.Bun.item));
  control.output(complete);
  full(task);
  const waiver = approve(f, task);
  full(task, {waiver});
  showsWaiver(ready(f, task), waiver, "baseline");

  control.output(complete.replace(cases.Bun.item("beta"), "[output truncated]\n"));
  const stage = full(task);
  const log = readFileSync(stage.log_path, "utf8");
  const reportedFailures = Number(log.match(/^\s+(\d+) fail$/m)?.[1]);
  expect(reportedFailures).toBe(2);
  expect((log.match(/^\(fail\)/gm) ?? []).length).toBe(1);
  expect(log).toContain("output truncated");
  blocked(f, task, task.repo, waiver);

  control.output(complete);
  full(task, {waiver});
  showsWaiver(ready(f, task), waiver, "baseline");
}), timeout);

for (const change of ["task", "repo", "branch", "stage", "policy", "environment"] as const) {
  test(`W3 a different ${change} keeps the same failure outside the approval scope`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const repo = f.initRepo("service");
    const sibling = change === "repo" ? f.siblingClone(repo) : undefined;
    const original = f.open(repo, "source-scope", "push", sibling ? [sibling] : []);
    original.review();
    targeted(original);
    control.output(generic(["alpha"]));
    const observed = full(original);
    const observedPolicy = original.evidence().at(-1)!.receipt.meta.policy_sha256;
    const waiver = approve(f, original);
    full(original, {waiver});
    expect(readiness(f, original, repo).ready).toBe(true);

    let current = original;
    let checkout = repo;
    let stage = "baseline";
    switch (change) {
      case "task":
        original.detach(repo);
        current = f.open(repo, "different-task", "push");
        break;
      case "repo":
        checkout = sibling!;
        break;
      case "branch":
        checkout = f.checkout(repo, "other-branch", repo.head());
        original.detach(repo);
        original.attach(checkout);
        break;
      case "stage":
        stage = "different-stage";
        control.configure({stage});
        break;
      case "policy":
        control.configure({policy: true});
        break;
      case "environment":
        control.configure({environment: "isolated"});
        break;
    }
    expect(checkout.head()).toBe(repo.head());
    current.review(checkout);
    targeted(current, checkout);
    const failure = full(current, {repo: checkout, stage});
    const observation = readFileSync(observed.log_path, "utf8");
    expect(readFileSync(failure.log_path, "utf8")).toBe(observation);
    const metadata = current.evidence().at(-1)!.receipt.meta;
    if (change === "environment") expect(metadata.environment).toBe("isolated");
    if (change === "policy") expect(metadata.policy_sha256).not.toBe(observedPolicy);
    blocked(f, current, checkout, waiver);
  }), timeout);
}

test("W3 two approvals for disjoint failures do not cover the combined failure", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "single-approval-set", "push");
  task.review();
  targeted(task);
  control.output(generic(["alpha"]));
  full(task);
  const first = approve(f, task);
  full(task, {waiver: first});
  showsWaiver(ready(f, task), first, "baseline");

  control.output(generic(["beta"]));
  full(task);
  const second = approve(f, task);
  full(task, {waiver: second});
  showsWaiver(ready(f, task), second, "baseline");

  control.output(generic(["alpha", "beta"]));
  full(task);
  const denial = blocked(f, task, task.repo, first);
  expect(JSON.stringify(denial)).not.toContain(second);
  const combined = approve(f, task);
  full(task, {waiver: combined});
  showsWaiver(ready(f, task), combined, "baseline");
}), timeout);

for (const mode of ["pass", "launch", "signal"] as const) {
  test(`W1 v0.7.3 stage ${mode} behavior remains compatible`, () => {
    function observe(cli: string) {
      let outcome: unknown;
      withLifecycle(cli, f => {
        const control = fixture(f);
        const runner = join(f.s.bin, "unlaunchable-stage");
        if (mode === "launch") {
          writeFileSync(runner, "#!/nonexistent/fixture-interpreter\n", {mode: 0o755});
          control.configure({command: [runner]});
        }
        const task = f.open(f.initRepo("service"), "non-comparable-termination", "push");
        task.review();
        targeted(task);
        control.output(mode === "signal" ? generic(["alpha"]) : "fixture passed\n", 0, mode === "signal");
        const result = task.verify();
        const summary = JSON.parse(result.out);
        const recorded = task.evidence().at(-1)!.receipt;
        const failure = recorded.meta.stages.find((stage: {stage: string}) => stage.stage === "baseline");
        expect(recorded.status).toBe(mode === "pass" ? "pass" : "fail");
        if (mode === "launch") expect(failure.output_excerpt).toMatch(/ENOENT|spawn|启动/i);
        if (mode === "signal") expect(failure.output_excerpt).toMatch(/SIGTERM/);
        const creation = create(f, task);
        expect(creation.code).toBe(1);
        expect(creation.err).toMatch(/no executed failed|failure|失败/i);
        expect(listed(f, task)).toEqual([]);
        const retried = task.verify();
        const readinessResult = readiness(f, task);
        expect(readinessResult.ready).toBe(mode === "pass");
        const normalize = (value: string) => value.replaceAll(f.s.root, "<fixture>");
        outcome = {
          verifyExit: result.code, retryExit: retried.code, creationExit: creation.code,
          results: summary.results.map(({stage, exit_code, waiver_id}: {stage: string; exit_code: number; waiver_id?: string}) =>
            ({stage, exit_code, waiver_id})),
          excerpt: normalize(failure.output_excerpt ?? ""),
          status: recorded.status, ready: readinessResult.ready,
        };
      });
      return outcome;
    }
    expect(observe(candidate)).toEqual(observe(v073));
  }, timeout);
}

for (const source of ["v0.7.3", "current"] as const) {
  for (const shift of ["head", "freeze"] as const) {
    test(`W4 ${source} strict binding cannot cross ${shift} changes despite current test evidence`, () =>
      withLifecycle(source === "v0.7.3" ? v073 : candidate, f => {
        const control = fixture(f);
        const task = f.open(f.initRepo("service"), "strict-stage-waiver", "push");
        task.review();
        targeted(task);
        control.output("");
        full(task);
        const revoked = approve(f, task);
        f.ledger("waiver", "revoke", revoked);
        const valid = approve(f, task);
        const rows = listed(f, task);
        expect(rows).toEqual(expect.arrayContaining([
          expect.objectContaining({waiver_id: revoked, status: "REVOKED", approval_seq: expect.any(Number)}),
          expect.objectContaining({waiver_id: valid, status: "APPROVED", approval_seq: expect.any(Number)}),
        ]));
        full(task, {waiver: valid});
        showsWaiver(ready(f, task), valid, "baseline");

        if (source === "v0.7.3") {
          f.s.ok([candidate, "sync", f.s.work]);
          expect(listed(f, task)).toEqual(expect.arrayContaining(rows.map(row => expect.objectContaining(row))));
          expect(f.ledger("verify", "--task", task.id, "--json").ok).toBe(true);
          showsWaiver(ready(f, task), valid, "baseline");
          const compatible = success(task.verify());
          expect(compatible).toMatchObject({ok: true, head: task.repo.head()});
          expect(task.evidence().filter(event => event.receipt.kind === "verify").at(-1)?.receipt).toMatchObject({
            status: "pass", meta: {stages: expect.arrayContaining([
              expect.objectContaining({stage: "baseline", exit_code: 19, waiver_id: valid}),
            ])},
          });
        }

        const head = task.repo.head();
        const freeze = task.status().spec.freeze_seq;
        if (shift === "head") f.bump(task.repo);
        else task.amend();
        expect(task.repo.head() === head).toBe(shift === "freeze");
        expect(task.status().spec.freeze_seq === freeze).toBe(shift === "head");
        task.review();
        targeted(task);
        full(task);
        blocked(f, task, task.repo, valid);
        expect(listed(f, task)).toEqual(expect.arrayContaining(rows.map(row => expect.objectContaining(row))));
      }), timeout);
  }
}

test("W4 stage and environment evidence waivers each clear only their own gap", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  requireEvidence(f, ["acceptance-fixture"]);
  const task = f.open(f.initRepo("service"), "independent-waiver-bindings", "push");
  task.review();
  targeted(task);
  control.output(generic(["alpha"]));
  full(task);

  expect(blocked(f, task).required_evidence).toContainEqual(expect.objectContaining({
    kind: "acceptance-fixture", status: "missing",
  }));
  const evidence = approveWaiver(f, task, "acceptance-fixture");
  full(task);
  showsWaiver(blocked(f, task), evidence, "acceptance-fixture");
  const stage = approve(f, task);
  f.ledger("waiver", "revoke", evidence);
  full(task, {waiver: stage});
  gaps(f, task, ["acceptance-fixture"]);
  expect(JSON.stringify(readiness(f, task))).not.toContain(evidence);
  const restored = approveWaiver(f, task, "acceptance-fixture");
  showsWaiver(ready(f, task), restored, "acceptance-fixture");
  showsWaiver(ready(f, task), stage, "baseline");
}), timeout);
