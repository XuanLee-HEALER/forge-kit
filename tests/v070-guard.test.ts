import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, releaseCLI } from "./helpers/historical-kit";
import { sandbox, type Sandbox } from "./v05-sandbox";

const task = "guard-fixture";
const spec = `.workbench/specs/${task}/test-spec.md`;
const lockTest = "contract.test.sh";
const policy = ".workbench/ship-policy.yaml";
const database = ".workbench/ledger/ledger.sqlite";
const fixtureTimeout = 30_000;

function setup(s: Sandbox) {
  const release = releaseCLI(s);
  s.ok([release, "init", s.work]);
  s.ok([release, "sync", s.work]);
  s.git(s.work, "init", "-b", "main");
  s.git(s.work, "config", "user.name", "Guard Fixture");
  s.git(s.work, "config", "user.email", "fixture@example.invalid");
  s.privateFile(lockTest, "before\n");
  s.git(s.work, "add", "--", lockTest);
  s.git(s.work, "commit", "-m", "Guard fixture baseline", "--", lockTest);
  const config = ".workbench/workbench.yaml";
  const current = parse(s.read(config));
  s.privateFile(config, stringify({
    ...current,
    repos: ["."],
    guard: {
      ...current.guard,
      prod_db_hosts: ["fixture-db.invalid"],
    },
  }));
  const ledger = (...args: string[]) => s.ok([s.forge, "ledger", ...args]);
  ledger("open", "--id", task, "--title", "Guard fixture", "--repo", ".", "--branch", "main",
    "--endpoint", "local", "--depth", "full");
  for (const file of ["ssot.md", "tech-spec.md", "test-spec.md"]) {
    s.privateFile(`.workbench/specs/${task}/${file}`, "before\n");
  }
  ledger("freeze", task, "--lock-tests", lockTest);
  return { release, ledger };
}

function hookInput(s: Sandbox, command: string, tool = "Bash") {
  return JSON.stringify({
    hook_event_name: "PreToolUse", cwd: s.work, session_id: "guard-fixture",
    tool_name: tool, tool_input: { command },
  });
}

function guard(s: Sandbox, command: string, tool?: string) {
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd: s.work, env: s.env, stdin: Buffer.from(hookInput(s, command, tool)), timeout: 12_000,
  });
  const stdout = result.stdout.toString().trim();
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return stdout ? JSON.parse(stdout).hookSpecificOutput : undefined;
}

function allow(s: Sandbox, command: string) {
  expect(guard(s, command), command).toBeUndefined();
  return s.ok(["bash", "-c", command]);
}

function deny(s: Sandbox, command: string, reason: RegExp, tool?: string) {
  const outcome = guard(s, command, tool);
  expect(outcome, command).toMatchObject({ permissionDecision: "deny" });
  expect(outcome.permissionDecisionReason, command).toMatch(reason);
}

test("G01 installed Guard allows literal heredoc, quoted pipe and nested local execution", () => {
  const s = sandbox();
  try {
    const { release } = setup(s);
    const manifest = Bun.TOML.parse(readFileSync(join(dirname(dirname(release)), "kit.toml"), "utf8")) as {
      managed: { bin_bundles: string[] };
    };
    const lock = JSON.parse(s.read(".workbench/kit-lock.json"));
    expect(manifest.managed.bin_bundles).toContain("cli.js");
    for (const name of manifest.managed.bin_bundles) {
      const target = `.workbench/bin/${name}`;
      expect(lock.managed_files[target]).toBe(digest(join(s.work, target)));
    }
    expect(existsSync(join(s.work, "node_modules"))).toBe(false);
    expect(existsSync(join(s.root, "node_modules"))).toBe(false);
    const output = `.workbench/runs/${task}/doc.md`;
    s.privateFile(output, "");
    const body = "> ship-policy.yaml | kubectl port-forward service/fixture 8000:8000 | redis-cli FLUSHALL\n";
    allow(s, `cat > ${output} <<'MARKDOWN'\n${body}MARKDOWN`);
    expect(s.read(output)).toBe(body);
    allow(s, "(printf '%s\\n' \"$(printf %s 'x|redis-cli FLUSHALL')\" | cat) > local.txt");
    expect(s.read("local.txt")).toBe("x|redis-cli FLUSHALL\n");
    allow(s, `printf '%s\\n' 'it'\\''s fine' > quote.txt`);
    expect(s.read("quote.txt")).toBe("it's fine\n");
    expect(existsSync(s.probeLog)).toBe(false);
  } finally {
    s.cleanup();
  }
}, fixtureTimeout);

test("G02 installed Guard inspects executable contexts, real SQL and protected targets", () => {
  const s = sandbox();
  try {
    setup(s);
    const before = [policy, database, spec, lockTest].map(path => digest(join(s.work, path)));
    deny(s, "printf '%s' ordinary | redis-cli FLUSHALL", /redis|FLUSHALL/i);
    deny(s, "(kubectl port-forward service/fixture 8000:8000)", /kubectl|port.forward/i);
    deny(s, 'printf %s "$(redis-cli FLUSHALL)"', /redis|FLUSHALL/i);
    deny(s, "cat < <(redis-cli FLUSHALL)", /redis|FLUSHALL/i);
    expect(guard(s, "psql -h fixture-db.invalid <<'SQL'\nSELECT 1;\nSQL")).toBeUndefined();
    deny(s, "psql -h fixture-db.invalid <<'SQL'\nDELETE FROM fixture;\nSQL", /prod|生产/i);
    deny(s, `printf '%s' sample > ${policy}`, /ship-policy|策略|保险丝/i);
    deny(s, `printf '%s' sample > ${database}`, /ledger|账本|保险丝/i);
    deny(s, `printf '%s' sample > ${spec}`, /冻结.*Spec|冻结.*规格/i);
    deny(s, `printf '%s' sample > ${lockTest}`, /冻结.*测试/i);
    deny(s, `*** Begin Patch\n*** Update File: ${spec}\n@@\n-before\n+after\n*** End Patch`, /冻结.*Spec|冻结.*规格/i, "apply_patch");
    deny(s, `python3 -c "open('${policy}', 'w').write('sample')"`, /ship-policy|策略|保险丝/i);
    expect([policy, database, spec, lockTest].map(path => digest(join(s.work, path)))).toEqual(before);
  } finally {
    s.cleanup();
  }
}, fixtureTimeout);

test("G03 malformed or indeterminate shell input fails closed and a stalled evaluator hits the fuse", async () => {
  const s = sandbox();
  try {
    setup(s);
    deny(s, `(printf '%s' sample > ${policy}`, /解析|语法|无法判定|fail.closed/i);
    deny(s, 'printf sample > "$UNKNOWN_TARGET"', /无法|不明确|变量|解析|目标/i);
    const started = performance.now();
    const process = Bun.spawn([s.forge, "guard"], {
      cwd: s.work, env: s.env, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 11_000,
    });
    // The installed outer Guard must stop an evaluator still waiting for stdin.
    process.stdin.write(hookInput(s, `printf sample > ${policy}`));
    process.stdin.flush();
    try {
      const [stdout, code] = await Promise.all([new Response(process.stdout).text(), process.exited]);
      expect(code).toBe(0);
      const outcome = JSON.parse(stdout).hookSpecificOutput;
      expect(outcome).toMatchObject({ permissionDecision: "deny" });
      expect(outcome.permissionDecisionReason).toMatch(/7000\s*ms|7\s*秒|timeout|超时/i);
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(6_800);
      expect(elapsed).toBeLessThan(10_500);
    } finally {
      process.stdin.end();
    }
  } finally {
    s.cleanup();
  }
}, fixtureTimeout);

test("G04 sed and perl edit only their actual in-place file arguments", () => {
  const s = sandbox();
  try {
    setup(s);
    const expression = "'s/before/after/'";
    // GNU sed has no separate empty suffix syntax. Exercise the BSD spelling in
    // Guard everywhere and execute the equivalent syntax available on this host.
    const bsd = process.platform === "darwin";
    s.privateFile("replace.sed", "s/before/after/\n");
    const cases = [
      { options: `sed -i '' -e ${expression}`, native: bsd ? undefined : `sed -i -e ${expression}` },
      { options: `sed -i.bak -e ${expression}`, backup: ".bak" },
      { options: "sed -i.bak -f replace.sed", backup: ".bak" },
      { options: `perl -pi -e ${expression}` },
      { options: `perl -pi.bak -e ${expression}`, backup: ".bak" },
    ];
    for (const [index, entry] of cases.entries()) {
      const target = `ordinary-${index}.txt`;
      s.privateFile(target, "before\n");
      expect(guard(s, `${entry.options} ${target}`), entry.options).toBeUndefined();
      chmodSync(join(s.work, target), 0o644);
      allow(s, `${entry.native ?? entry.options} ${target}`);
      expect(s.read(target), entry.options).toBe("after\n");
      if (entry.backup) expect(s.read(target + entry.backup)).toBe("before\n");
      deny(s, `${entry.options} ${spec}`, /冻结.*Spec|冻结.*规格/i);
    }
    expect(s.read(spec)).toBe("before\n");
    expect(s.read("replace.sed")).toBe("s/before/after/\n");
  } finally {
    s.cleanup();
  }
}, fixtureTimeout);

test("G05 guarded compound amend and write requires a separate amend first", () => {
  const s = sandbox();
  try {
    const { ledger } = setup(s);
    const before = JSON.parse(ledger("spec-status", task));
    const amend = `"${s.forge}" ledger amend ${task} --scope test_spec --reason 'fixture correction'`;
    const write = `printf 'after\\n' > ${spec}`;
    deny(s, `${amend} && ${write}`, /单独|separate/i);
    expect(JSON.parse(ledger("spec-status", task))).toEqual(before);
    expect(s.read(spec)).toBe("before\n");
    allow(s, amend);
    allow(s, write);
    expect(s.read(spec)).toBe("after\n");
  } finally {
    s.cleanup();
  }
}, fixtureTimeout);
