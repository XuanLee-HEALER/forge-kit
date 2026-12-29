import { afterAll, beforeAll, expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
});
afterAll(() => bundle.cleanup());

function inspect(s: Sandbox, cwd: string, command: string) {
  // The shell text is hook input only. No database client or editor is spawned.
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd,
    env: s.env,
    timeout: 12_000,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd,
        session_id: "fixture-main",
        tool_name: "Bash",
        tool_input: { command },
      }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

const protectedHost = "static-fixture.invalid";
const ordinaryHost = "ordinary-fixture.invalid";

function configureDatabase(s: Sandbox) {
  const path = ".workbench/workbench.yaml";
  const config = parse(s.read(path));
  s.privateFile(
    path,
    stringify({
      ...config,
      guard: { ...config.guard, prod_db_hosts: [protectedHost] },
    }),
  );
}

test(
  "functions pass call-site SQL input to the installed Guard",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const definition = `fixture_query() { psql -h ${protectedHost}; }`;
      const inputs = [
        (sql: string) => `${definition}\nfixture_query <<'QUERY'\n${sql}\nQUERY`,
        (sql: string) => `${definition}\nprintf '%s\\n' '${sql}' | fixture_query`,
      ];
      for (const input of inputs) {
        expect(inspect(s, s.work, input("SELECT 1;"))).toBeUndefined();
        // A harmless rollback still requires Guard to distinguish the input from a read-only query.
        expect(inspect(s, s.work, input("ROLLBACK;"))).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
        });
      }
    }),
  30_000,
);

test(
  "the installed Guard sees connection settings at direct and nested function calls",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const definitions = "fixture_query() { psql; }\nfixture_outer() { fixture_query; }";
      for (const name of ["fixture_query", "fixture_outer"]) {
        const input = (host: string, sql: string) =>
          `${definitions}\nPGHOST=${host} ${name} <<'QUERY'\n${sql}\nQUERY`;
        expect(inspect(s, s.work, input(protectedHost, "SELECT 1;")), name).toBeUndefined();
        expect(inspect(s, s.work, input(ordinaryHost, "ROLLBACK;")), name).toBeUndefined();
        expect(inspect(s, s.work, input(protectedHost, "ROLLBACK;")), name).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
        });
      }
    }),
  30_000,
);

test(
  "environment wrappers pass effective database settings to an inner shell",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const input = (prefix: string, sql: string) => `${prefix} bash -c 'psql' <<'QUERY'\n${sql}\nQUERY`;
      const withProtectedHost = `PGHOST=${ordinaryHost} env PGHOST=${protectedHost}`;
      const withOrdinaryHost = `PGHOST=${protectedHost} env PGHOST=${ordinaryHost}`;
      expect(inspect(s, s.work, input(withProtectedHost, "SELECT 1;"))).toBeUndefined();
      expect(inspect(s, s.work, input(withProtectedHost, "ROLLBACK;"))).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
      });
      expect(inspect(s, s.work, input(withOrdinaryHost, "ROLLBACK;"))).toBeUndefined();
      expect(inspect(s, s.work, input(`PGHOST=${protectedHost} env -i`, "ROLLBACK;"))).toBeUndefined();
    }),
  30_000,
);

test(
  "the installed Guard pairs each function call's host with its own input",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const definition = "fixture_query() { psql; }";
      const call = (host: string, sql: string) => `PGHOST=${host} fixture_query <<'QUERY'\n${sql}\nQUERY`;
      const protectedRead = call(protectedHost, "SELECT 1;");
      const ordinaryRollback = call(ordinaryHost, "ROLLBACK;");

      for (const calls of [
        [protectedRead, ordinaryRollback],
        [ordinaryRollback, protectedRead],
      ]) {
        expect(inspect(s, s.work, [definition, ...calls].join("\n"))).toBeUndefined();
      }
      const protectedRollback = call(protectedHost, "ROLLBACK;");
      const ordinaryRead = call(ordinaryHost, "SELECT 1;");
      for (const calls of [
        [protectedRollback, ordinaryRead],
        [ordinaryRead, protectedRollback],
      ]) {
        expect(inspect(s, s.work, [definition, ...calls].join("\n"))).toMatchObject({
          permissionDecision: "deny",
          permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
        });
      }
    }),
  30_000,
);

test(
  "SQL connection settings only affect the relevant client",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const rollback = "<<'QUERY'\nROLLBACK;\nQUERY";
      const productionDenial = {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
      };
      for (const command of [
        `export MYSQL_HOST=${protectedHost}\npsql ${rollback}`,
        `PGHOST=${protectedHost} mysql ${rollback}`,
        `PGSERVICE=unrelated-fixture mysql ${rollback}`,
        `PGHOST=${protectedHost} curl -X POST https://${ordinaryHost}/fixture`,
      ]) {
        expect(inspect(s, s.work, command), command).toBeUndefined();
      }
      for (const command of [
        `PGHOST=${protectedHost} psql ${rollback}`,
        `MYSQL_HOST=${protectedHost} mysql ${rollback}`,
        `curl -X POST https://${protectedHost}/fixture`,
      ]) {
        expect(inspect(s, s.work, command), command).toMatchObject(productionDenial);
      }
    }),
  30_000,
);

test(
  "later loop iterations use connection settings left by earlier iterations",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const loop = (nextHost: string, sql: string) =>
        [
          `export PGHOST=${ordinaryHost}`,
          "for pass in first second; do",
          "  psql <<'QUERY'",
          sql,
          "QUERY",
          `  export PGHOST=${nextHost}`,
          "done",
        ].join("\n");
      expect(inspect(s, s.work, loop(ordinaryHost, "ROLLBACK;"))).toBeUndefined();
      expect(inspect(s, s.work, loop(protectedHost, "SELECT 1;"))).toBeUndefined();
      expect(inspect(s, s.work, loop(protectedHost, "ROLLBACK;"))).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
      });
    }),
  30_000,
);

test(
  "in-place editor backup paths are checked against frozen files",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const task = f.open(repo, "static-editor-guard");
      f.s.privateFile("service/contract", "temporary edit source\n");
      const frozen = "service/contract.txt";
      const ordinary = "service/contract";
      const before = [f.s.read(frozen), f.s.read(ordinary)];
      const frozenState = task.status().spec;
      const frozenDenial = {
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/冻结.*测试|frozen.*test/i),
      };
      const commands = [
        (suffix: string) => `sed -i'${suffix}' -e 's/temporary/fixture/' contract`,
        (suffix: string) => `gsed --in-place='${suffix}' -e 's/temporary/fixture/' contract`,
        (suffix: string) => `perl -pi'${suffix}' -e 's/temporary/fixture/' contract`,
      ];
      for (const command of commands) {
        expect(inspect(f.s, repo.dir, command(".scratch"))).toBeUndefined();
        expect(inspect(f.s, repo.dir, command(".txt"))).toMatchObject(frozenDenial);
      }
      // BSD sed takes the next argument as its suffix. GNU sed treats it as an input file.
      const splitSuffix = (editor: string, suffix: string) =>
        `${editor} -i '${suffix}' -e 's/temporary/fixture/' contract`;
      f.s.privateFile("service/.scratch", "ordinary operand\n");
      f.s.privateFile("service/.txt", "ordinary operand\n");
      expect(inspect(f.s, repo.dir, splitSuffix("sed", ".scratch"))).toBeUndefined();
      expect(inspect(f.s, repo.dir, splitSuffix("gsed", ".txt"))).toBeUndefined();
      const splitDecision = inspect(f.s, repo.dir, splitSuffix("sed", ".txt"));
      if (process.platform === "darwin") {
        expect(splitDecision).toMatchObject(frozenDenial);
      } else {
        expect(splitDecision).toBeUndefined();
      }
      expect([f.s.read(frozen), f.s.read(ordinary)]).toEqual(before);
      expect(task.status().spec).toEqual(frozenState);
    }),
  30_000,
);

test(
  "SQL fast-track policy does not change the installed production database fuse",
  () =>
    withLifecycle(candidate, ({ s }) => {
      configureDatabase(s);
      const path = ".workbench/ship-policy.yaml";
      const policy = parse(s.read(path));
      const baseline = inspect(s, s.work, `psql -h ${protectedHost} -c 'ROLLBACK;'`);
      expect(baseline).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/prod.*数据库|production.*database/i),
      });
      for (const forbid_db_rw of [true, false]) {
        s.privateFile(path, stringify({ fast_track: { ...policy.fast_track, forbid_db_rw } }));
        expect(inspect(s, s.work, `psql -h ${protectedHost} -c 'ROLLBACK;'`)).toEqual(baseline);
      }
    }),
  30_000,
);
