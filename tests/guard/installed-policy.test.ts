import { expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { commandSummary } from "../helpers/v071-redaction";
import { sandbox, type Sandbox } from "../helpers/sandbox";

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
  s.privateFile(
    config,
    stringify({
      ...current,
      repos: ["."],
      guard: {
        ...current.guard,
        prod_db_hosts: ["fixture-db.invalid"],
      },
    }),
  );
  const ledger = (...args: string[]) => s.ok([s.forge, "ledger", ...args]);
  ledger(
    "open",
    "--id",
    task,
    "--title",
    "Guard fixture",
    "--repo",
    ".",
    "--branch",
    "main",
    "--endpoint",
    "local",
    "--depth",
    "full",
  );
  for (const file of ["ssot.md", "tech-spec.md", "test-spec.md"]) {
    s.privateFile(
      `.workbench/specs/${task}/${file}`,
      file === "ssot.md" ? "before\n" + "\n\n## Assumptions & Missing Inputs\n- NONE\n" : "before\n",
    );
  }
  ledger("freeze", task, "--lock-tests", lockTest);
  return { release, ledger };
}

function hookInput(s: Sandbox, command: string, tool = "Bash") {
  return JSON.stringify({
    hook_event_name: "PreToolUse",
    cwd: s.work,
    session_id: "guard-fixture",
    tool_name: tool,
    tool_input: { command },
  });
}

function guard(s: Sandbox, command: string, tool?: string) {
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd: s.work,
    env: s.env,
    stdin: Buffer.from(hookInput(s, command, tool)),
    timeout: 12_000,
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

test(
  "G01 installed Guard allows literal heredoc, quoted pipe and nested local execution",
  () => {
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
      const body =
        "> ship-policy.yaml | kubectl port-forward service/fixture 8000:8000 | redis-cli FLUSHALL\n";
      allow(s, `cat > ${output} <<'MARKDOWN'\n${body}MARKDOWN`);
      expect(s.read(output)).toBe(body);
      allow(s, "(printf '%s\\n' \"$(printf %s 'x|redis-cli FLUSHALL')\" | cat) > local.txt");
      expect(s.read("local.txt")).toBe("x|redis-cli FLUSHALL\n");
      allow(s, `printf '%s\\n' 'it'\\''s fine' > quote.txt`);
      expect(s.read("quote.txt")).toBe("it's fine\n");
      symlinkSync(Bun.which("rg")!, join(s.bin, "rg"));
      s.privateFile("ordinary/known-file", "sample");
      expect(allow(s, "ls ordinary | rg '^known-file$'")).toBe("known-file\n");
      expect(existsSync(s.probeLog)).toBe(false);
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "G02 installed Guard inspects executable contexts, real SQL and protected targets",
  () => {
    const s = sandbox();
    try {
      setup(s);
      const before = [policy, database, spec, lockTest].map((path) => digest(join(s.work, path)));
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
      deny(s, `"${s.forge}" ledger-hook`, /ledger-hook|账本/i);
      deny(s, "if true; then redis-cli flushdb; fi", /redis|flushdb/i);
      deny(s, "kubectl get secret fixture", /kubectl|secret/i);
      s.privateFile("ordinary/target", "before");
      allow(s, "cd ordinary; printf '%s' after > target");
      expect(s.read("ordinary/target")).toBe("after");
      deny(s, "cd .workbench; printf '%s' after > ship-policy.yaml", /ship-policy|策略|保险丝/i);
      deny(
        s,
        `*** Begin Patch\n*** Update File: ${spec}\n@@\n-before\n+after\n*** End Patch`,
        /冻结.*Spec|冻结.*规格/i,
        "apply_patch",
      );
      deny(s, `python3 -c "open('${policy}', 'w').write('sample')"`, /ship-policy|策略|保险丝/i);
      expect([policy, database, spec, lockTest].map((path) => digest(join(s.work, path)))).toEqual(before);
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "G03 malformed or indeterminate shell input fails closed and a stalled evaluator hits the fuse",
  async () => {
    const s = sandbox();
    try {
      setup(s);
      deny(s, "(printf '%s' sample", /解析|语法|无法判定|fail.closed/i);
      expect(allow(s, "(printf '%s' sample)")).toBe("sample");
      deny(s, 'printf sample > "$UNKNOWN_TARGET"', /无法|不明确|变量|解析|目标/i);
      const started = performance.now();
      const process = Bun.spawn([s.forge, "guard"], {
        cwd: s.work,
        env: s.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 11_000,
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
      expect(allow(s, "printf recovered")).toBe("recovered");
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "G04 sed and perl edit only their actual in-place file arguments",
  () => {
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
  },
  fixtureTimeout,
);

test(
  "G05 guarded compound amend and write requires a separate amend first",
  () => {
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
      for (const outsideScope of ["ssot.md", "tech-spec.md"]) {
        deny(s, `printf 'after\\n' > .workbench/specs/${task}/${outsideScope}`, /冻结.*Spec|冻结.*规格/i);
      }
      allow(s, write);
      allow(s, `printf 'after\\n' > ${lockTest}`);
      expect(s.read(spec)).toBe("after\n");
      expect(s.read(lockTest)).toBe("after\n");
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "G04 shared Git protections preserve HEAD, index and working files",
  () => {
    const s = sandbox();
    try {
      setup(s);
      s.privateFile(lockTest, "operator edits\n");
      const state = () => ({
        head: s.git(s.work, "rev-parse", "HEAD"),
        index: s.git(s.work, "ls-files", "--stage"),
        file: digest(join(s.work, lockTest)),
      });
      const before = state();
      for (const command of [
        "git stash",
        "git checkout -- " + lockTest,
        "git restore " + lockTest,
        "git reset --hard",
        "git commit --amend -m fixture",
        "git add -A",
        "git add .",
      ]) {
        deny(s, command, /共享工作树|shared worktree/i);
      }
      expect(allow(s, "git ls-files --stage")).toBe(before.index);
      expect(allow(s, "cat " + policy)).toBe(s.read(policy));
      expect(state()).toEqual(before);
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

const sqlShellArg = (sql: string) => "'" + sql.replaceAll("'", "'\\''") + "'";
const psql = "psql -h fixture-db.invalid -c ";
const protectedDb = /prod(?:uction)?[^\n]*(?:\bdb\b|database|数据库)|生产数据库/i;

test(
  "Q01 five production clients and the locked SQLite ledger use the read-only boundary",
  () => {
    const s = sandbox();
    try {
      setup(s);
      const before = digest(join(s.work, database));
      for (const client of [
        psql,
        "usql postgres://fixture-db.invalid/test -c ",
        "mysql -h fixture-db.invalid -e ",
        "sqlite3 fixture-db.invalid.sqlite ",
        "clickhouse-client --host fixture-db.invalid --query ",
      ]) {
        expect(guard(s, client + sqlShellArg("SELECT 1;")), client).toBeUndefined();
        deny(s, client + sqlShellArg("ROLLBACK;"), protectedDb);
      }
      const sqlite = `sqlite3 ${database} `;
      expect(guard(s, sqlite + sqlShellArg("SELECT 1;"))).toBeUndefined();
      deny(s, sqlite + sqlShellArg("ROLLBACK;"), /ledger|账本/i);
      expect(digest(join(s.work, database))).toBe(before);
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "Q02–Q03 production SQL checks statement semantics and approved read-only meta commands",
  () => {
    const s = sandbox();
    try {
      setup(s);
      for (const sql of [
        "SELECT 1;",
        ";; -- DROP TABLE pretend;\n /* UPDATE pretend; */ SELECT 'DELETE; ROLLBACK'; ;",
        "WITH sampled AS (SELECT 1) SELECT * FROM sampled;",
        "EXPLAIN SELECT 1;",
        "EXPLAIN ANALYZE SELECT 1;",
        "EXPLAIN DELETE FROM fixture;",
        "SHOW search_path;",
        "DESCRIBE fixture;",
        "DESC fixture;",
        "VALUES (1), (2);",
        ...["d fixture", "dt public.*", "di", "dv", "ds", "df", "dn", "du", "l", "conninfo", "timing on"].map(
          (meta) => "\\" + meta,
        ),
      ]) {
        const command = psql + sqlShellArg(sql);
        expect(guard(s, command), sql).toBeUndefined();
      }
      for (const sql of [
        "SELECT id INTO retained FROM fixture;",
        "SELECT nextval('fixture_sequence');",
        "WITH changes AS (DELETE FROM fixture RETURNING id) SELECT * FROM changes;",
        "EXPLAIN ANALYZE UPDATE fixture SET id = 1;",
        "SELECT 1; ROLLBACK;",
        "unclassified statement;",
        "\\dtables",
        "INSERT INTO fixture VALUES (1);",
        "UPDATE fixture SET id = 1;",
        "DELETE FROM fixture;",
        "DROP TABLE fixture;",
        "ALTER TABLE fixture ADD value INT;",
        "CREATE TABLE fixture (id INT);",
        "TRUNCATE TABLE fixture;",
        "COPY fixture FROM '/tmp/fixture';",
        "DO $$ BEGIN NULL; END $$;",
        "CALL fixture();",
        "SET search_path TO public;",
        "GRANT SELECT ON fixture TO guest;",
      ]) {
        deny(s, psql + sqlShellArg(sql), protectedDb);
      }
      expect(guard(s, psql + sqlShellArg("SELECT id FROM fixture;"))).toBeUndefined();
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);

test(
  "Q04 Guard and cmdfmt agree on direct and heredoc SQL classification",
  () => {
    const s = sandbox();
    try {
      setup(s);
      for (const [sql, readable] of [
        ["SELECT 'DELETE or ROLLBACK';", true],
        ["ROLLBACK;", false],
        ["SELECT 1; ROLLBACK;", false],
      ] as const) {
        for (const command of [psql + sqlShellArg(sql), `psql -h fixture-db.invalid <<'SQL'\n${sql}\nSQL`]) {
          if (readable) expect(guard(s, command), command).toBeUndefined();
          else deny(s, command, protectedDb);
          const summary = JSON.parse(commandSummary(s, command));
          expect(summary.action, command).toMatch(readable ? /\bread\b|只读/i : /\bwrite\b|approv|写|批准/i);
        }
      }
    } finally {
      s.cleanup();
    }
  },
  fixtureTimeout,
);
