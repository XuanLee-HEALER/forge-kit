import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { historicalKit, releaseCLI } from "./helpers/historical-kit";
import {
  approveWaiver, configure as requireEvidence, gaps, readiness, ready, showsWaiver, type Fixture, type Repo, type Task,
} from "./helpers/v073-evidence";
import { refusal, success, withLifecycle } from "./helpers/v070-lifecycle";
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
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
    const { output, code, terminate } = JSON.parse(readFileSync(${JSON.stringify(input)}, "utf8"));
    appendFileSync(${JSON.stringify(invocations)}, "stage executed\\n");
    writeFileSync(1, Buffer.from(output, "base64"));
    if (terminate) process.kill(process.pid, "SIGTERM");
    else process.exit(code);
  `;
  const original = parse(f.s.read(configPath));
  function configure(change: {stage?: string; policy?: boolean; environment?: string; command?: string[];
    serviceOnly?: boolean; parser?: {argv: string[]; cwd?: string; inputs?: string[]; purpose?: string} | "missing"} = {}) {
    const config = structuredClone(original);
    config.extensions.actions.baseline.argv = change.command ?? ["bun", "-e", program + (change.policy ? "\n// policy changed" : "")];
    if (change.environment) config.extensions.verification.environment = change.environment;
    if (change.stage) {
      config.extensions.stages[change.stage] = config.extensions.stages.baseline;
      config.extensions.verification.stages = ["compile", change.stage, "integration"];
    }
    if (change.serviceOnly) config.extensions.verification.repos = {sibling: {stages: ["compile"]}};
    if (change.parser) {
      config.extensions.stages[change.stage ?? "baseline"].failure_parser = "parse-baseline";
      if (change.parser !== "missing") config.extensions.actions["parse-baseline"] = {purpose: "parse", ...change.parser};
    }
    f.s.privateFile(configPath, stringify(config));
  }
  configure();
  function output(output: string | Buffer, code = 19, terminate = false) {
    writeFileSync(input, JSON.stringify({output: Buffer.from(output).toString("base64"), code, terminate}));
  }
  const runs = () => readFileSync(invocations, "utf8").trim().split("\n").length;
  return { configure, output, runs };
}

function create(f: Fixture, task: Task, repo = task.repo, stage = "baseline", extra: string[] = []) {
  return f.call("ledger", "waiver", "create", "--task", task.id, "--repo", repo.name,
    "--sha", repo.head(), "--stage", stage, "--reason", reason, ...extra);
}

function listed(f: Fixture, task: Task) {
  return f.ledger("waiver", "list", "--task", task.id) as {
    waiver_id: string; status: string; approval_seq?: number; failure_fingerprint?: unknown;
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
  expect(run.out, run.err).not.toBe("");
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

const protocol = (failures: unknown[]) => JSON.stringify({version: 1, failures});
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const expectedFingerprint = (...identifiers: string[]) => ({
  version: 1, features: [...new Set(identifiers)].map(hash).sort(),
});
const parserProgram = `
  import { readFileSync, writeFileSync } from "node:fs";
  const text = readFileSync(0, "utf8");
  writeFileSync(1, JSON.stringify({version: 1, failures: text.trimEnd().split("\\n")}));
`;
const parserError = /failure_parser|fingerprint|指纹/i;

function instanceParser(f: Fixture, program: string, inputs?: string[]) {
  f.s.privateFile("parser-fixture/parser.ts", program);
  return {argv: ["bun", "./parser.ts"], cwd: "parser-fixture", inputs};
}

function trackedParser(repo: Repo, program: string) {
  writeFileSync(join(repo.dir, "parser.ts"), program);
  repo.git("add", "--", "parser.ts");
  repo.git("commit", "-m", "Add fixture parser");
  return {argv: ["bun", "./parser.ts"], cwd: repo.name};
}

test("F01 direct protocol hashes trimmed UTF-8 identifiers deterministically", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "direct-protocol", "push");
  const expected = expectedFingerprint("alpha", "检查", "beta");
  for (const names of [["检查", "alpha", "beta", " alpha "], [" beta ", "检查", "检查", "alpha", "beta"]]) {
    const bytes = protocol(names);
    control.output(bytes);
    const stage = full(task);
    expect(readFileSync(stage.log_path, "utf8")).toBe(bytes);
    expect(stage.failure_fingerprint).toEqual(expected);
  }
}), timeout);

const invalidUtf8 = Buffer.concat([Buffer.from('{"version":1,"failures":["alpha","'), Buffer.from([0xc3, 0x28]), Buffer.from('"]}')]);
const badProtocols = {
  "invalid UTF-8": invalidUtf8,
  "invalid JSON": '{"version":1,"failures":["alpha"]',
  "non-object": '["alpha"]',
  "wrong version": '{"version":2,"failures":["alpha"]}',
  "missing version": '{"failures":["alpha"]}',
  "missing failures": '{"version":1}',
  "non-array": '{"version":1,"failures":"alpha"}',
  "empty failures": protocol([]),
  "non-string": protocol(["alpha", 7]),
  "blank identifier": protocol(["alpha", " \t"]),
  "redacted identifier": '{"version":1,"failures":["alpha","key:\\u002a**"]}',
  "redacted PEM": protocol(["alpha", "key:[redacted PEM]"]),
  "truncated identifier": protocol(["alpha", "[output truncated]"]),
  "ordinary diagnostics": "ERROR: Invalid fixture contract\n",
};

test("F02 malformed and ordinary diagnostics cannot create a precise fingerprint", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "invalid-direct-protocol", "push");
  for (const [label, bytes] of Object.entries(badProtocols)) {
    control.output(bytes);
    const stage = full(task);
    expect(stage.failure_fingerprint, label).toBeUndefined();
    if (label === "invalid UTF-8") expect(readFileSync(stage.log_path)).toEqual(invalidUtf8);
    const legacy = success(create(f, task));
    expect(legacy.status, label).toBe("PENDING");
    expect(legacy.failure_fingerprint, label).toBeUndefined();
  }
  expect(listed(f, task)).toHaveLength(Object.keys(badProtocols).length);
  expect(listed(f, task).every(row => row.status === "PENDING" && row.failure_fingerprint === undefined)).toBe(true);
  blocked(f, task);
}), timeout);

const byteLimit = 4 * 1024 * 1024;
function paddedProtocol() {
  const payload = protocol(["检查"]);
  return payload + " ".repeat(byteLimit - Buffer.byteLength(payload));
}

test("F03 direct protocol applies inclusive byte and unique-feature limits", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "protocol-limits", "push");
  const names = Array.from({length: 4096}, (_, index) => "failure-" + index);
  control.output(protocol([...names, names[0], names[0], names[100]]));
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint(...names));

  control.output(protocol([...names, "one-more"]));
  expect(full(task).failure_fingerprint).toBeUndefined();

  const atLimit = paddedProtocol();
  expect(Buffer.byteLength(atLimit)).toBe(byteLimit);
  control.output(atLimit);
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("检查"));

  const aboveLimit = atLimit + " ";
  expect(Buffer.byteLength(aboveLimit)).toBe(byteLimit + 1);
  control.output(aboveLimit);
  expect(full(task).failure_fingerprint).toBeUndefined();
  expect(listed(f, task)).toEqual([]);
}), timeout);

test("F04 parser receives complete log bytes and the stage checkout without a direct-protocol fallback", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const repo = f.initRepo("service");
  const task = f.open(repo, "parser-input", "push");
  const diagnostic = Buffer.from("failure=检查\r\n\x1b[31mfixture\x1b[0m");
  const parser = `
    import { readFileSync, realpathSync, writeFileSync } from "node:fs";
    const bytes = readFileSync(0);
    if (bytes.toString("hex") !== ${JSON.stringify(diagnostic.toString("hex"))}) process.exit(5);
    if (realpathSync(process.env.FORGE_VERIFY_CHECKOUT) !== realpathSync(${JSON.stringify(repo.dir)})) process.exit(6);
    if (process.env.FORGE_SESSION_ID || process.env.PROBE_LOG) process.exit(7);
    writeFileSync(2, "Parser stderr is separate from the official log");
    writeFileSync(1, ${JSON.stringify(protocol(["检查", "alpha", "beta"]))});
  `;
  control.configure({parser: instanceParser(f, parser)});
  control.output(diagnostic);
  const observed = full(task);
  expect(readFileSync(observed.log_path)).toEqual(diagnostic);
  expect(observed.failure_fingerprint).toEqual(expectedFingerprint("检查", "alpha", "beta"));

  control.output(protocol(["alpha"]));
  expect(full(task).failure_fingerprint).toBeUndefined();
  refusal(create(f, task), parserError);
  expect(listed(f, task)).toEqual([]);
  blocked(f, task);
}), timeout);

test("F05 parser execution and protocol failures cannot create a stage waiver", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "parser-fail-closed", "push");
  const outputs = {
    "at limit": paddedProtocol(),
    "nonzero": protocol(["alpha"]),
    "timeout": protocol(["alpha"]),
    "oversize": paddedProtocol() + " ",
    "empty": badProtocols["empty failures"],
    "invalid JSON": badProtocols["invalid JSON"],
    "invalid UTF-8": invalidUtf8,
    "redacted": protocol(["alpha", "***"]),
    "redacted PEM": badProtocols["redacted PEM"],
    "truncated": badProtocols["truncated identifier"],
  };
  const responsePath = f.s.privateFile("parser-fixture/parser-responses.json", JSON.stringify(
    Object.fromEntries(Object.entries(outputs).map(([key, value]) => [key, Buffer.from(value).toString("base64")]))
  ));
  const parser = `
    import { readFileSync, writeFileSync } from "node:fs";
    const mode = readFileSync(0, "utf8").trim();
    const output = JSON.parse(readFileSync(${JSON.stringify(responsePath)}, "utf8"))[mode];
    writeFileSync(1, Buffer.from(output, "base64"));
    if (mode === "timeout") await Bun.sleep(30000);
    if (mode === "nonzero") process.exit(7);
  `;
  control.configure({parser: instanceParser(f, parser, ["parser-responses.json"])});
  function denied(label: string) {
    control.output(label + "\n");
    const started = performance.now();
    expect(full(task).failure_fingerprint, label).toBeUndefined();
    const elapsed = performance.now() - started;
    if (label === "timeout") expect(elapsed).toBeGreaterThanOrEqual(4_500);
    expect(elapsed, label).toBeLessThan(12_000);
    refusal(create(f, task), parserError);
    expect(performance.now() - started, label).toBeLessThan(24_000);
    expect(listed(f, task), label).toEqual([]);
  }
  control.output("at limit\n");
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("检查"));
  // Isolate failed captures from the prior valid official failure for the same HEAD.
  task.amend();
  for (const mode of Object.keys(outputs).filter(mode => mode !== "at limit")) denied(mode);

  const launch = f.s.privateFile("parser-fixture/broken-parser", "#!/nonexistent/fixture-interpreter\n");
  chmodSync(launch, 0o755);
  control.configure({parser: {argv: ["./broken-parser"], cwd: "parser-fixture"}});
  denied("unlaunchable");
  blocked(f, task);
}), timeout);

test("F06 configuration requires a parse action and guards parser side effects", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "parser-boundaries", "push");
  control.output(protocol(["alpha"]));
  const rejected = [
    {parser: "missing", error: /failure_parser.*registered action.*purpose parse/i},
    {parser: {argv: ["bun", "-e", "process.exit(0)"], purpose: "verify"}, error: /failure_parser.*parse/i},
    {parser: {argv: ["./.workbench/bin/forge", "--help"]}, error: /recursively invokes Forge/i},
    {parser: {argv: ["sh", "./.workbench/bin/forge", "--help"]}, error: /recursively invokes Forge/i},
  ] as const;
  for (const {parser, error} of rejected) {
    control.configure({parser: parser === "missing" ? parser : {...parser, argv: [...parser.argv]}});
    refusal(f.call("instance", "list", "--json"), error);
    refusal(task.verify(), error);
    refusal(create(f, task), error);
    expect(task.events().filter(event => event.event_type === "BASELINE_WAIVER_CREATED")).toEqual([]);
  }

  const server = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: {open(socket) { socket.end(); }, data() {}},
  });
  try {
    const sentinel = join(task.repo.dir, "parser-side-effect.txt");
    const parser = `
      import { readFileSync, writeFileSync } from "node:fs";
      readFileSync(0);
      try { writeFileSync(${JSON.stringify(sentinel)}, "fixture write"); }
      catch (error) {
        if (!["EACCES", "EPERM", "EROFS"].includes(error.code)) process.exit(8);
      }
      let connected = false;
      try {
        const socket = await Bun.connect({
          hostname: "127.0.0.1", port: ${server.port}, socket: {data() {}},
        });
        socket.end("fixture request");
        connected = true;
      } catch {}
      if (connected) process.exit(9);
      writeFileSync(1, ${JSON.stringify(protocol(["alpha"]))});
    `;
    const probe = Bun.spawnSync([process.execPath, "-e", parser], {cwd: f.s.work, stdin: Buffer.from("fixture")});
    expect(probe.exitCode, probe.stderr.toString()).toBe(9);
    expect(readFileSync(sentinel, "utf8")).toBe("fixture write");
    rmSync(sentinel);
    control.configure({parser: instanceParser(f, parser)});
    success(f.call("instance", "list", "--json"));
    expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
    expect(existsSync(sentinel)).toBe(false);
  } finally {
    server.stop(true);
  }
}), timeout);

test("F07 parser-based waivers require targeted evidence and an approved subset", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  control.configure({parser: instanceParser(f, parserProgram)});
  const task = f.open(f.initRepo("service"), "parser-waiver-lifecycle", "push");
  task.review();
  const diagnose = (...names: string[]) => control.output(names.join("\n") + "\n");
  diagnose("alpha", "beta");
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
  const waiver = approve(f, task);
  const approval = listed(f, task).find(row => row.waiver_id === waiver)!;
  expect(approval.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));

  diagnose("alpha");
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
  blocked(f, task, task.repo, waiver);
  const testReceipt = targeted(task);
  for (const names of [["beta", "alpha", "beta"], ["alpha"]]) {
    diagnose(...names);
    expect(full(task, {waiver})).toMatchObject({
      exit_code: 19, waiver_id: waiver, waiver_approval_seq: approval.approval_seq,
      targeted_seq: testReceipt.seq, failure_fingerprint: expectedFingerprint(...names),
    });
    showsWaiver(ready(f, task), waiver, "baseline");
  }

  diagnose("alpha", "gamma");
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "gamma"));
  blocked(f, task, task.repo, waiver);
  refusal(task.targeted(task.repo, true), /targeted|fail|exit/i);
  diagnose("alpha");
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
  blocked(f, task, task.repo, waiver);

  targeted(task);
  control.output("fixture passed\n", 0);
  expect(full(task, {exit: 0}).failure_fingerprint).toBeUndefined();
  expect(JSON.stringify(ready(f, task))).not.toContain(waiver);
  expect(control.runs()).toBe(7);
}), timeout);

for (const changed of ["executable", "interpreter script", "declared input"] as const) {
  test(`F08 instance parser ${changed} content invalidates approvals and official receipts`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const executable = f.s.privateFile("parser-fixture/parser-executable",
      "#!/bin/sh\nIFS= read -r line || exit 2\n[ \"$line\" = alpha ] || exit 3\nprintf '%s' '" + protocol(["alpha"]) + "'\n");
    chmodSync(executable, 0o755);
    const script = f.s.privateFile("parser-fixture/parser-program.ts", parserProgram + '\nreadFileSync("parser-input.txt");\n');
    const input = f.s.privateFile("parser-fixture/parser-input.txt", "fixture\n");
    control.configure({parser: changed === "executable" ? {argv: ["./parser-executable"], cwd: "parser-fixture"} :
      {argv: ["bun", "./parser-program.ts"], cwd: "parser-fixture", inputs: ["parser-input.txt"]}});
    const task = f.open(f.initRepo("service"), "parser-policy", "push");
    task.review();
    targeted(task);
    const head = task.repo.head();
    const freeze = task.status().spec.freeze_seq;
    control.output("alpha\n");
    const metadata = () => task.evidence().filter(row => row.receipt.kind === "verify").at(-1)!.receipt.meta;
    expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
    const original = metadata();
    const pending = success(create(f, task));
    const waiver = approve(f, task);
    expect(pending).toMatchObject({status: "PENDING", policy_sha256: original.policy_sha256});
    full(task, {waiver});
    expect(metadata().policy_sha256).toBe(original.policy_sha256);
    showsWaiver(ready(f, task), waiver, "baseline");

    const file = changed === "executable" ? executable : changed === "interpreter script" ? script : input;
    writeFileSync(file, changed === "interpreter script"
      ? readFileSync(file, "utf8") + "// Changed bytes\n"
      : readFileSync(file, "utf8") + "# Changed bytes\n");
    const approval = f.approve(pending.waiver_id);
    expect(approval.map(item => item.text).join("\n")).toMatch(/policy|策略/i);
    expect(listed(f, task)).toContainEqual(expect.objectContaining({waiver_id: pending.waiver_id, status: "PENDING"}));
    const before = listed(f, task);
    refusal(create(f, task), /policy|策略|verification|验证/i);
    expect(listed(f, task)).toEqual(before);

    expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha"));
    expect(task.repo.head()).toBe(head);
    expect(task.status().spec.freeze_seq).toBe(freeze);
    expect(metadata().environment).toBe(original.environment);
    expect(metadata().policy_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(metadata().policy_sha256).not.toBe(original.policy_sha256);
    blocked(f, task, task.repo, waiver);
  }), timeout);
}

for (const mode of ["parser", "direct"] as const) {
  test(`F09 ${mode} replay only trusts unchanged official logs after isolated checkout cleanup`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const repo = f.initRepo("service");
    control.configure({environment: "isolated", serviceOnly: true, ...(mode === "parser" && {parser: trackedParser(repo, parserProgram)})});
    const task = f.open(repo, "official-log-replay", "push");
    const diagnostic = mode === "parser" ? "alpha\nbeta\n" : protocol(["alpha", "beta"]);
    control.output(diagnostic);
    const stage = full(task);
    expect(stage.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
    expect(stage.output_boundary.checkout).not.toBe(repo.dir);
    expect(existsSync(stage.output_boundary.checkout)).toBe(false);
    expect(readFileSync(stage.log_path, "utf8")).toBe(diagnostic);
    expect(stage.output_sha256).toBe(hash(diagnostic));
    const positive = success(create(f, task));
    expect(positive.failure_fingerprint).toEqual(stage.failure_fingerprint);
    expect(listed(f, task)).toContainEqual(expect.objectContaining({
      waiver_id: positive.waiver_id, failure_fingerprint: stage.failure_fingerprint,
    }));

    const alternate = f.s.privateFile("self-provided-log.txt", diagnostic);
    const baseline = ["--baseline-log", alternate];
    writeFileSync(stage.log_path, diagnostic.replace("beta", "zeta"));
    for (const tamper of ["changed", "deleted"] as const) {
      if (tamper === "deleted") rmSync(stage.log_path);
      const previous = listed(f, task);
      const attempted = create(f, task, repo, "baseline", baseline);
      if (mode === "parser") {
        refusal(attempted, parserError);
        expect(listed(f, task)).toEqual(previous);
      } else {
        const legacy = success(attempted);
        expect(legacy).toMatchObject({status: "PENDING"});
        expect(legacy.failure_fingerprint).toBeUndefined();
        expect(listed(f, task)).toContainEqual(expect.objectContaining({waiver_id: legacy.waiver_id, status: "PENDING"}));
      }
    }
  }), timeout);
}

test("F09a replay rejects a different valid fingerprint even when it is a subset", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const repo = f.initRepo("service");
  const diagnostic = "fixture failure\n";
  const live = protocol(["alpha", "beta"]);
  const replay = protocol(["alpha"]);
  const parser = `
    import { readFileSync, realpathSync, writeFileSync } from "node:fs";
    if (readFileSync(0, "utf8") !== ${JSON.stringify(diagnostic)}) process.exit(7);
    const task = ${JSON.stringify(repo.dir)};
    const fromTask = process.cwd() === realpathSync(task);
    writeFileSync(1, fromTask ? ${JSON.stringify(replay)} : ${JSON.stringify(live)});
  `;
  control.configure({environment: "isolated", serviceOnly: true, parser: trackedParser(repo, parser)});
  const task = f.open(repo, "replay-subset-denied", "push");
  const head = repo.head();
  const freeze = task.status().spec.freeze_seq;
  control.output(diagnostic);
  const stage = full(task);
  const official = readFileSync(stage.log_path);
  const policy = task.evidence().at(-1)!.receipt.meta.policy_sha256;
  expect(stage.failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
  expect(existsSync(stage.output_boundary.checkout)).toBe(false);
  expect(hash(official)).toBe(stage.output_sha256);

  for (const [cwd, expected] of [[repo.dir, replay], [f.s.work, live]]) {
    const probe = Bun.spawnSync([process.execPath, "-e", parser], {cwd, stdin: official});
    expect(probe.exitCode, probe.stderr.toString()).toBe(0);
    expect(probe.stdout.toString()).toBe(expected);
  }
  refusal(create(f, task), parserError);
  expect(listed(f, task)).toEqual([]);
  expect(repo.head()).toBe(head);
  expect(task.status().spec.freeze_seq).toBe(freeze);
  expect(readFileSync(stage.log_path)).toEqual(official);
  expect(full(task).failure_fingerprint).toEqual(expectedFingerprint("alpha", "beta"));
  expect(task.evidence().at(-1)!.receipt.meta.policy_sha256).toBe(policy);
}), timeout);

for (const shift of ["head", "freeze", "both"] as const) {
  test(`W2 current test evidence permits waiver reuse after changing ${shift}`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const task = f.open(f.initRepo("service"), "waiver-next-iteration", "push");
    task.review();
    const originalTest = targeted(task);
    control.output(protocol(["alpha", "beta"]));
    full(task);
    const waiver = approve(f, task);
    control.output(protocol(["alpha"]));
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

for (const change of ["task", "repo", "branch", "stage", "policy", "environment"] as const) {
  test(`W3 a different ${change} keeps the same failure outside the approval scope`, () => withLifecycle(candidate, f => {
    const control = fixture(f);
    const repo = f.initRepo("service");
    const sibling = change === "repo" ? f.siblingClone(repo) : undefined;
    const original = f.open(repo, "source-scope", "push", sibling ? [sibling] : []);
    original.review();
    targeted(original);
    control.output(protocol(["alpha"]));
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
  control.output(protocol(["alpha"]));
  full(task);
  const first = approve(f, task);
  full(task, {waiver: first});
  showsWaiver(ready(f, task), first, "baseline");

  control.output(protocol(["beta"]));
  full(task);
  const second = approve(f, task);
  full(task, {waiver: second});
  showsWaiver(ready(f, task), second, "baseline");

  control.output(protocol(["alpha", "beta"]));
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
        control.output(mode === "signal" ? protocol(["alpha"]) : "fixture passed\n", 0, mode === "signal");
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
    test(`F10/W4 ${source} strict binding cannot cross ${shift} changes despite current test evidence`, () =>
      withLifecycle(source === "v0.7.3" ? v073 : candidate, f => {
        const control = fixture(f);
        const task = f.open(f.initRepo("service"), "strict-stage-waiver", "push");
        task.review();
        targeted(task);
        control.output(source === "current" ? "ERROR: Invalid fixture contract\n" : "");
        if (source === "current") {
          refusal(create(f, task), /no executed failed|失败/i);
          expect(listed(f, task)).toEqual([]);
        }
        expect(full(task).failure_fingerprint).toBeUndefined();
        const creation = create(f, task);
        const legacy = success(creation);
        expect(legacy).toMatchObject({status: "PENDING", stage_id: "baseline"});
        expect(legacy.failure_fingerprint).toBeUndefined();
        if (source === "current") expect(creation.err).toContain("forge instance contract failure_parser");
        const revoked = legacy.waiver_id;
        f.approve(revoked);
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

test("F10 legacy waivers stay bound to their stage, environment and policy", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  const task = f.open(f.initRepo("service"), "legacy-stage-policy", "push");
  task.review();
  targeted(task);
  control.output("ERROR: Invalid fixture contract\n");
  const stage = full(task);
  expect(stage.failure_fingerprint).toBeUndefined();
  const waiver = approve(f, task);
  const original = listed(f, task).find(row => row.waiver_id === waiver)!;
  expect(original.failure_fingerprint).toBeUndefined();
  full(task, {waiver});
  showsWaiver(ready(f, task), waiver, "baseline");

  const head = task.repo.head();
  const freeze = task.status().spec.freeze_seq;
  for (const change of [{stage: "renamed-stage"}, {policy: true}, {environment: "isolated"}]) {
    control.configure(change);
    const failure = full(task, {stage: change.stage});
    expect(readFileSync(failure.log_path)).toEqual(readFileSync(stage.log_path));
    expect(failure.failure_fingerprint).toBeUndefined();
    expect(task.repo.head()).toBe(head);
    expect(task.status().spec.freeze_seq).toBe(freeze);
    blocked(f, task, task.repo, waiver);
  }
}), timeout);

test("W4 stage and environment evidence waivers each clear only their own gap", () => withLifecycle(candidate, f => {
  const control = fixture(f);
  requireEvidence(f, ["acceptance-fixture"]);
  const task = f.open(f.initRepo("service"), "independent-waiver-bindings", "push");
  task.review();
  targeted(task);
  control.output(protocol(["alpha"]));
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
