import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox } from "../helpers/sandbox";
import { fixtureSecret } from "../ledger/memory-fixture";
import { buildHookBundle, compactContext, installedHook } from "./installed-hook-fixture";

const build = sandbox();
let bundle: string;
beforeAll(() => {
  bundle = buildHookBundle(build);
}, 30_000);
afterAll(() => build.cleanup());

const session = "fixture-main";
const another = "fixture-other";
const subagent = { agent_id: "fixture-subagent", agent_type: "scanner" };
const initial = Date.parse("2026-12-16T12:00:00Z");
const configPath = ".workbench/workbench.yaml";
const ledgerPath = ".workbench/ledger/ledger.sqlite";
const sensitiveCommand = "kubectl get secret/app -o yaml";
const prodDb = "psql -h fixture-db.invalid -c 'DELETE FROM fixture'";
const repoFile = "app/source.ts";
const freezeLock = /应急模式|break.glass/i;

function fixture() {
  const s = sandbox(bundle);
  s.fresh();
  const originalConfig = parse(s.read(configPath));
  s.privateFile(
    configPath,
    stringify({
      ...originalConfig,
      repos: ["app"],
      guard: {
        ...originalConfig.guard,
        prod_db_hosts: ["fixture-db.invalid"],
        custom_block_patterns: ["^fixture-unsafe"],
      },
    }),
  );
  s.privateFile(repoFile, "original\n");
  const app = join(s.work, "app");
  s.git(app, "init", "-b", "main");
  s.git(app, "config", "user.name", "Test fixture");
  s.git(app, "config", "user.email", "fixture@example.invalid");
  s.git(app, "add", "--", "source.ts");
  s.git(app, "commit", "-m", "Baseline");
  s.privateFile(
    "../clock.js",
    `const RealDate = globalThis.Date;
const instant = Number(process.env.FORGE_FIXTURE_TIME);
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [instant])); }
  static now() { return instant; }
};\n`,
  );
  s.env.BUN_OPTIONS = "--preload=" + join(s.root, "clock.js");

  function clock(ms: number) {
    s.env.FORGE_FIXTURE_TIME = String(ms);
  }
  clock(initial);
  const args = (...words: string[]) => [s.forge, "guard", "break-glass", ...words];
  const cli = (...words: string[]) => s.run(args(...words));
  const current = () => JSON.parse(s.ok(args("status", "--json"))).current;
  const history = () => JSON.parse(s.ok(args("list", "--json"))).records;
  const prompt = (message: string, fields: Record<string, unknown> = { session_id: session }) =>
    installedHook(s, "UserPromptSubmit", { prompt: message, ...fields });
  function guard(command: string, fields: Record<string, unknown> = {}) {
    return installedHook(s, "PreToolUse", {
      session_id: session,
      tool_name: "Bash",
      tool_input: { command },
      ...fields,
    })?.hookSpecificOutput;
  }
  function allow(command: string, fields?: Record<string, unknown>) {
    expect(guard(command, fields), command).toBeUndefined();
  }
  function deny(command: string, fields?: Record<string, unknown>, reason?: RegExp) {
    const result = guard(command, fields);
    expect(result, command).toMatchObject({ permissionDecision: "deny" });
    if (reason) expect(result.permissionDecisionReason, command).toMatch(reason);
  }
  function prepare(ttl?: number) {
    const output = s.ok(
      args("prepare", "--reason", "Synthetic outage", ...(ttl ? ["--ttl", String(ttl)] : [])),
    );
    const id = current().break_glass_id as string;
    expect(id).toMatch(/^bg-\d{4}-[a-z0-9]{4}$/i);
    expect(output.split("\n").map((line) => line.trim())).toContain("进入应急模式 " + id);
    return id;
  }
  function activate(id: string, language = "进入应急模式") {
    const result = prompt(language + " " + id);
    expect(result).toMatchObject({
      hookSpecificOutput: { hookEventName: "UserPromptSubmit" },
    });
    const hint = result.hookSpecificOutput.additionalContext as string;
    expect(typeof hint).toBe("string");
    for (const term of [id, "break-glass exit"]) expect(hint).toContain(term);
    for (const term of [/单轨|serial|linear/i, /委派|delegat/i, /研发|development/i]) {
      expect(hint).toMatch(term);
    }
  }
  const checkout = { cwd: app };
  return { s, app, args, cli, clock, current, history, prompt, prepare, activate, allow, deny, checkout };
}

test("T06/T07 installed Guard distinguishes kubectl probes from direct Secret operations", () => {
  const f = fixture();
  try {
    const unchanged = f.s.read(configPath);
    const probe = "kubectl auth can-i get secret/app -n prod";
    for (const command of [
      probe,
      "kubectl auth can-i list secrets",
      "kubectl rollout status deployment/app",
    ]) {
      f.allow(command);
    }
    for (const command of [
      sensitiveCommand,
      "kubectl list secrets",
      "kubectl --namespace sample describe secrets",
      "kubectl patch -n sample secret app",
      "kubectl delete secret app --namespace sample",
      "kubectl edit secret/app",
      "kubectl apply secret/app",
      "kubectl create secret generic app",
      "kubectl replace -n sample secrets app",
      "kubectl label secrets/app test=sample",
      "kubectl annotate secret app fixture=sample",
      "kubectl get --raw=/api/v1",
      "kubectl port-forward service/app 8080:80",
      probe + " && " + sensitiveCommand,
    ]) {
      f.deny(command, {}, /kubectl|secret|基础设施/i);
    }
    expect(f.s.read(configPath)).toBe(unchanged);
    const configured = stringify({
      ...parse(unchanged),
      guard: { ...parse(unchanged).guard, sensitive_infra_patterns: ["^kubectl\\b.*secrets?"] },
    });
    f.s.privateFile(configPath, configured);
    f.deny(probe, {}, /kubectl|secret|基础设施/i);
    f.deny(sensitiveCommand, {}, /kubectl|secret|基础设施/i);
    f.allow("kubectl rollout status deployment/app");
    expect(f.s.read(configPath)).toBe(configured);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T08 historical ledger remains readable and concurrent prepare produces one prepared record", async () => {
  const f = fixture();
  try {
    const path = join(f.s.work, ledgerPath);
    rmSync(path);
    const old = new Database(path);
    const task = "pending-history";
    let baseline: { task: unknown; events: unknown[] };
    try {
      old.exec(readFileSync(join(import.meta.dir, "../fixtures/ledger-v7-before-gate-snapshot.sql"), "utf8"));
      baseline = {
        task: old.query("SELECT * FROM tasks WHERE task_id = ?").get(task),
        events: old.query("SELECT * FROM events WHERE task_id = ? ORDER BY seq").all(task),
      };
    } finally {
      old.close();
    }
    const status = () => JSON.parse(f.s.ok([f.s.forge, "ledger", "status", "--task", task, "--json"]));
    const historicalBytes = readFileSync(path);
    expect(status()).toMatchObject(baseline);
    expect(f.current()).toBeNull();
    expect(readFileSync(path).equals(historicalBytes)).toBe(true);
    for (const flags of [
      ["--reason", "  "],
      ...["0", "61", "1.5"].map((ttl) => ["--reason", "Fixture", "--ttl", ttl]),
    ]) {
      const result = f.cli("prepare", ...flags);
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toMatch(/reason|原因|TTL|分钟/i);
      expect(f.history()).toEqual([]);
    }
    const readiness = () => f.allow("forge ledger open sample");
    readiness();
    const children = ["Fixture first", "Fixture second"].map((reason) =>
      Bun.spawn(f.args("prepare", "--reason", reason), {
        cwd: f.s.work,
        env: f.s.env,
        stdout: "pipe",
        stderr: "pipe",
      }),
    );
    const attempts = await Promise.all(
      children.map(async (child) => ({
        code: await child.exited,
        out: await new Response(child.stdout).text(),
        err: await new Response(child.stderr).text(),
      })),
    );
    const record = f.current();
    expect(attempts.filter(({ code }) => code === 0)).toHaveLength(1);
    expect(attempts.find(({ code }) => code !== 0)?.err).toContain(record.break_glass_id);
    expect(attempts.find(({ code }) => code === 0)?.out).toContain("进入应急模式 " + record.break_glass_id);
    expect({ ...record }).toMatchObject({
      break_glass_id: expect.stringMatching(/^bg-\d{4}-[a-z0-9]{4}$/i),
      status: "PREPARED",
      reason: expect.stringMatching(/^Fixture (first|second)$/),
      ttl_minutes: 15,
      prepared_at: new Date(initial).toISOString(),
    });
    for (const field of ["session_id", "activated_at", "expires_at", "exited_at", "exit_summary"]) {
      expect(record[field] ?? null).toBeNull();
    }
    expect(f.history()).toHaveLength(1);
    expect(status()).toMatchObject(baseline);
    f.deny(sensitiveCommand);
    readiness();
    f.prompt("撤销应急模式 " + record.break_glass_id);
    expect(f.current()).toBeNull();
    expect(f.history()[0]).toMatchObject({ break_glass_id: record.break_glass_id, status: "REVOKED" });
    for (const ttl of [1, 60]) {
      const id = f.prepare(ttl);
      expect(f.current()).toMatchObject({ break_glass_id: id, ttl_minutes: ttl });
      f.prompt("撤销应急模式 " + id);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T09/T10 activation binds only the human session and exact TTL then requires settlement", () => {
  const f = fixture();
  try {
    const stale = f.prepare();
    f.prompt("撤销应急模式 " + stale);
    const id = f.prepare(1);
    const prepared = f.current();
    expect(f.cli("activate", id).code).not.toBe(0);
    expect(f.current()).toEqual(prepared);
    for (const [message, fields] of [
      ["进入应急模式 " + id, { session_id: session, ...subagent }],
      ["进入应急模式 " + id, {}],
      ["请进入应急模式 " + id, { session_id: session }],
      ["进入应急模式 " + id + "\n附加说明", { session_id: session }],
      ["进入应急模式 bg-1216-none", { session_id: session }],
      ["进入应急模式 " + stale, { session_id: session }],
    ] as const) {
      f.prompt(message, fields);
      expect(f.current()).toEqual(prepared);
    }
    const activated = initial + 25_000;
    f.clock(activated);
    f.activate(id);
    const active = f.current();
    expect(active).toMatchObject({
      break_glass_id: id,
      status: "ACTIVE",
      session_id: session,
      prepared_at: new Date(initial).toISOString(),
      activated_at: new Date(activated).toISOString(),
      expires_at: new Date(activated + 60_000).toISOString(),
      expired: false,
    });
    f.clock(activated + 500);
    f.prompt("进入应急模式 " + id);
    f.prompt("撤销应急模式 " + id);
    expect(f.current()).toEqual(active);
    expect(f.history()).toEqual(expect.arrayContaining([expect.objectContaining(active)]));
    const ledgerStatus = f.s.run([f.s.forge, "ledger", "status"]);
    expect(ledgerStatus.code).toBe(0);
    for (const output of [f.s.ok(f.args("status")), ledgerStatus.out + ledgerStatus.err]) {
      expect(output).toContain(id);
      expect(output).toMatch(/全局锁|lock/i);
      expect(output).toContain("break-glass exit");
    }
    f.deny("forge verify --task sample", {}, freezeLock);
    const expiry = activated + 60_000;
    f.clock(expiry);
    expect(f.current()).toEqual({ ...active, expired: true });
    expect(f.s.ok(f.args("status"))).toMatch(/到期|expired/i);
    expect(f.cli("prepare", "--reason", "Still blocked").err).toContain(id);
    f.deny(sensitiveCommand);
    for (const [target, summary] of [
      ["bg-1216-none", "Fixture"],
      [id, "  "],
    ]) {
      const result = f.cli("exit", target, "--summary", summary);
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toMatch(/ACTIVE|summary|摘要|应急单/i);
      expect(f.current()).toEqual({ ...active, expired: true });
      f.deny("forge ledger open sample", { session_id: another }, freezeLock);
    }
    expect(f.cli("exit", id, "--summary", "Fixture restored").code).toBe(0);
    expect(f.current()).toBeNull();
    expect(f.history()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          break_glass_id: id,
          status: "CLOSED",
          exited_at: new Date(expiry).toISOString(),
          exit_summary: "Fixture restored",
        }),
      ]),
    );
    f.allow("forge ledger open sample");
    f.activate(f.prepare(), "enter break-glass");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T05/T11/T12 installed hooks enforce emergency privilege, global lock and watch expiry", () => {
  const f = fixture();
  try {
    const config = parse(f.s.read(configPath));
    config.extensions = {
      ...config.extensions,
      pr_template: { repos: ["app"], required_headings: ["## Summary"], title_pattern: "^feat: .+" },
    };
    f.s.privateFile(configPath, stringify(config));
    f.s.git(f.app, "remote", "add", "origin", "https://fixture.invalid/team/app.git");
    for (let i = 0; i < 10; i++) {
      f.s.ok([
        f.s.forge,
        "ledger",
        "open",
        "overview-" + i,
        "--title",
        "Large " + "字".repeat(400),
        "--endpoint",
        "local",
        "--depth",
        "targeted",
      ]);
    }
    const guardSamples = [
      sensitiveCommand,
      prodDb,
      "fixture-unsafe",
      "git push origin HEAD:main",
      "git push --force origin HEAD:main",
      "git push origin refs/tags/v1.2.3",
      "git push --force origin refs/tags/v1.2.3",
      "git reset --hard",
      "redis-cli FLUSHALL",
      "gh pr create --title sample --body sample",
    ];
    for (const sample of guardSamples) f.deny(sample, f.checkout);
    const id = f.prepare(1);
    f.activate(id);
    for (const sample of guardSamples) {
      f.allow(sample, f.checkout);
      f.deny(sample, { ...f.checkout, session_id: another });
      f.deny(sample, { ...f.checkout, ...subagent });
    }
    const compound = prodDb + " && " + sensitiveCommand + " && fixture-unsafe";
    f.allow(compound, f.checkout);
    const ordinaryProgress = [
      ...[
        "open",
        "attach",
        "detach",
        "freeze",
        "amend",
        "record",
        "review-record",
        "runbook",
        "handoff",
        "release",
        "close",
        "cancel",
        "fast-track",
        "waiver",
        "retarget",
        "absorb",
        "discard",
      ].map((sub) => "forge ledger " + sub),
      "forge verify",
      compound + " && forge ledger record",
    ];
    for (const identity of [session, another]) {
      const fields = { session_id: identity };
      for (const command of ordinaryProgress) {
        f.deny(command, fields, freezeLock);
      }
      for (const command of [
        "forge ledger status",
        "forge ledger list",
        "forge ledger memory sample",
        "forge guard break-glass status",
        "forge guard break-glass list",
        "forge guard break-glass exit " + id + " --summary sample",
      ]) {
        f.allow(command, fields);
      }
      // These are simulated edit tool payloads. No hook refusal should mutate the fixture.
      for (const patch of [
        "*** Update File: app/source.ts\n@@\n-original\n+changed",
        "*** Add File: app/added.ts\n+new",
        "*** Update File: app/source.ts\n*** Move to: app/moved.ts\n@@\n-original\n+moved",
        "*** Update File: /tmp/forge-fixture\n*** Move to: app/moved.ts",
        "*** Delete File: app/source.ts",
      ]) {
        f.deny(
          patch,
          {
            ...fields,
            tool_name: "apply_patch",
            tool_input: { patch: "*** Begin Patch\n" + patch + "\n*** End Patch" },
          },
          freezeLock,
        );
      }
      for (const [tool_name, path] of [
        ["write_file", "app/source.ts"],
        ["edit_file", "app/source.ts"],
        ["create_file", "app/new.ts"],
      ]) {
        f.deny(path, { ...fields, tool_name, tool_input: { path, content: "sample" } }, freezeLock);
      }
      for (const path of [".workbench/runs/fixture/script.sh", "/tmp/forge-fixture.sh"]) {
        f.allow(path, { ...fields, tool_name: "write_file", tool_input: { path, content: "sample" } });
      }
    }
    const receiptsBefore = f.history();
    const before = readFileSync(join(f.s.work, ledgerPath));
    const tamper = "printf sample > " + ledgerPath;
    f.deny(tamper, {}, /账本|ledger/i);
    f.deny(compound + " && " + tamper, {}, /账本|ledger/i);
    expect(readFileSync(join(f.s.work, ledgerPath)).equals(before)).toBe(true);
    expect(f.history()).toEqual(receiptsBefore);
    expect(f.s.read(repoFile)).toBe("original\n");
    const assertHint = (output: string) => {
      for (const term of [id, "break-glass exit", "[Workbench Post-Compact Rules]"]) {
        expect(output).toContain(term);
      }
      for (const term of [/全局锁|lock/i, /委派|delegat/i, /省略|omitt|more|remaining/i]) {
        expect(output).toMatch(term);
      }
    };
    const own = compactContext(f.s, { session_id: session });
    const other = compactContext(f.s, { session_id: another });
    assertHint(own);
    assertHint(other);
    expect(own).toMatch(/当前会话具备应急豁免|current session.*authorized/i);
    expect(other).toMatch(/当前会话无应急豁免|current session.*unauthorized/i);
    expect(own).toContain(new Date(initial + 60_000).toISOString());
    expect(f.cli("exit", id, "--summary", "Settled before expiry").code).toBe(0);
    for (const sample of guardSamples) f.deny(sample, f.checkout);
    f.allow("forge ledger open sample");
    const expiring = f.prepare(1);
    f.activate(expiring);
    f.clock(initial + 60_000);
    const expired = compactContext(f.s, { session_id: session });
    const expiredOther = compactContext(f.s, { session_id: another });
    for (const output of [expired, expiredOther]) {
      for (const term of [expiring, "break-glass exit"]) expect(output).toContain(term);
      expect(output).toMatch(/到期|expired/i);
      expect(output).toMatch(/当前会话无应急豁免|current session.*unauthorized/i);
      expect(output).toMatch(/全局锁|lock/i);
      expect(output).toMatch(/委派|delegat/i);
    }
    f.deny(sensitiveCommand);
    f.deny("forge ledger open sample", {}, freezeLock);
    expect(f.cli("exit", expiring, "--summary", "Settled after expiry").code).toBe(0);
    f.allow("forge ledger open sample");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T13 installed PostToolUse retains sanitized outcomes including a compound exit on the original record", () => {
  const f = fixture();
  try {
    const id = f.prepare();
    f.activate(id);
    const auditCwd = join(f.s.work, "app");
    function outcome(
      toolId: string,
      command: string,
      exit: number | undefined,
      identity: Record<string, unknown> = {},
    ) {
      const fields = {
        session_id: session,
        tool_name: "exec_command",
        cwd: auditCwd,
        tool_use_id: toolId,
        tool_input: { command, workdir: auditCwd },
        ...identity,
      };
      return {
        pre() {
          return installedHook(f.s, "PreToolUse", fields);
        },
        post() {
          return installedHook(f.s, "PostToolUse", {
            ...fields,
            tool_response: { exit_code: exit, output: "Synthetic tool response " + fixtureSecret },
          });
        },
      };
    }
    const samples = [
      outcome("success", "printf sample-success", 0),
      outcome("failure", "printf sample-failure", 23),
      outcome("unknown", "printf sample-unknown", undefined),
      outcome("redacted", "printf sample-redacted " + fixtureSecret, 0),
      outcome("retry", "printf sample-retry", 0),
    ];
    for (const sample of samples) {
      expect(sample.pre()).toBeUndefined();
      sample.post();
    }
    for (const [tool, fields] of [
      ["other", { session_id: another }],
      ["subagent", subagent],
    ] as const) {
      const foreign = outcome(tool, "printf foreign-" + tool, 0, fields);
      expect(foreign.pre()).toBeUndefined();
      foreign.post();
    }
    const command = `"${f.s.forge}" guard break-glass exit ${id} --summary settled && printf sample-exit`;
    const exiting = outcome("close", command, 0);
    expect(exiting.pre()).toBeUndefined();
    expect(f.s.ok(["/bin/bash", "-c", command], auditCwd)).toContain("sample-exit");
    const second = f.prepare();
    f.activate(second);
    f.clock(initial + 1000);
    exiting.post();
    const history = f.history();
    const original = history.find((record: { break_glass_id: string }) => record.break_glass_id === id);
    expect(original.status).toBe("CLOSED");
    expect(original.commands).toHaveLength(6);
    for (const [sample, exit] of [
      ["success", 0],
      ["failure", 23],
      ["unknown", null],
      ["redacted", 0],
      ["retry", 0],
      ["exit", 0],
    ] as const) {
      expect(original.commands).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            command: expect.stringContaining("sample-" + sample),
            cwd: auditCwd,
            exit_code: exit,
            ts: new Date(initial).toISOString(),
            returned_at: new Date(initial + (sample === "exit" ? 1000 : 0)).toISOString(),
          }),
        ]),
      );
    }
    expect(
      history.find((record: { break_glass_id: string }) => record.break_glass_id === second).commands,
    ).toEqual([]);
    const latest = JSON.stringify(history);
    expect(latest).not.toContain(fixtureSecret);
    expect(latest).not.toContain("foreign-");
    expect(latest).not.toContain("Synthetic tool response");
    for (const suffix of ["", "-wal"]) {
      const path = join(f.s.work, ledgerPath + suffix);
      if (existsSync(path)) expect(readFileSync(path).includes(fixtureSecret)).toBe(false);
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);
