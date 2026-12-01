import { afterAll, beforeAll, expect, test } from "bun:test";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { withLifecycle } from "../helpers/v070-lifecycle";
import { sandbox, type Sandbox } from "../v05-sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => { candidate = releaseCLI(bundle); });
afterAll(() => bundle.cleanup());

function inspect(s: Sandbox, cwd: string, command: string) {
  // The shell text is hook input only. No database client or editor is spawned.
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd, env: s.env, timeout: 12_000,
    stdin: Buffer.from(JSON.stringify({
      hook_event_name: "PreToolUse", cwd, session_id: "fixture-main",
      tool_name: "Bash", tool_input: { command },
    })),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

test("functions pass call-site SQL input to the installed Guard", () => withLifecycle(candidate, ({s}) => {
  const path = ".workbench/workbench.yaml";
  const config = parse(s.read(path));
  s.privateFile(path, stringify({
    ...config, guard: { ...config.guard, prod_db_hosts: ["static-fixture.invalid"] },
  }));
  const definition = "fixture_query() { psql -h static-fixture.invalid; }";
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
}), 30_000);

test("in-place editor backup paths are checked against frozen files", () => withLifecycle(candidate, f => {
  const repo = f.initRepo("service");
  const task = f.open(repo, "static-editor-guard");
  f.s.privateFile("service/contract", "temporary edit source\n");
  const frozen = "service/contract.txt";
  const ordinary = "service/contract";
  const before = [f.s.read(frozen), f.s.read(ordinary)];
  const frozenState = task.status().spec;
  const commands = [
    (suffix: string) => `sed -i '${suffix}' -e 's/temporary/fixture/' contract`,
    (suffix: string) => `sed -i'${suffix}' -e 's/temporary/fixture/' contract`,
    (suffix: string) => `perl -pi'${suffix}' -e 's/temporary/fixture/' contract`,
  ];
  for (const command of commands) {
    expect(inspect(f.s, repo.dir, command(".scratch"))).toBeUndefined();
    expect(inspect(f.s, repo.dir, command(".txt"))).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringMatching(/冻结.*测试|frozen.*test/i),
    });
  }
  expect([f.s.read(frozen), f.s.read(ordinary)]).toEqual(before);
  expect(task.status().spec).toEqual(frozenState);
}), 30_000);
