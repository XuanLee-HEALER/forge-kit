import { expect, test } from "bun:test";
import { join } from "node:path";
import { executorFixture } from "../helpers/executor";
import { bootstrap, sandbox } from "../helpers/sandbox";

const f = executorFixture();

test("verify preserves the option boundary, spaced and empty operands, and a literal child help flag", async () => {
  const script = join(f.root, "print arguments.ts");
  const through = ["--flag=value", "two words", "--help", "--", "", "trailing"];
  const write = (exit: number) =>
    Bun.write(script, `console.log(JSON.stringify(process.argv.slice(2))); process.exit(${exit});\n`);
  const run = () =>
    f.cli("verify", ["--task=task", "--repo", "service", "--kind=test", "--", "bun", script, ...through]);
  for (const childExit of [19, 0]) {
    await write(childExit);
    const result = run();
    const stdout = result.stdout.toString();
    const stderr = result.stderr.toString();
    expect(result.exitCode, stdout + stderr).toBe(childExit ? 1 : 0);
    expect(stderr).toBe("");
    const report = JSON.parse(stdout);
    expect(report).toMatchObject({
      ok: childExit === 0,
      task_id: "task",
      head: f.head,
      results: [{ kind: "test", stage: "test", command: ["bun", script, ...through], exit_code: childExit }],
    });
    expect(report.results[0].output_excerpt).toContain(JSON.stringify(through));
    expect(f.evidence().at(-1)).toMatchObject({
      kind: "test",
      status: childExit ? "fail" : "pass",
      meta: { exit_code: childExit, command: ["bun", script, ...through] },
    });
  }
});

test("the installed ledger hook still consumes SessionStart stdin and produces its JSON output", () => {
  const s = sandbox();
  try {
    s.ok([bootstrap, "init", s.work]);
    const id = "hook-input";
    s.ok([
      s.forge,
      "ledger",
      "open",
      "--id",
      id,
      "--title",
      "Hook input fixture",
      "--endpoint",
      "investigation",
      "--depth",
      "targeted",
    ]);
    const before = s.ok([s.forge, "ledger", "status", "--task", id, "--json"]);
    const hook = Bun.spawnSync([s.forge, "ledger-hook"], {
      cwd: s.work,
      env: s.env,
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "SessionStart",
          cwd: s.work,
          source: "startup",
        }),
      ),
    });
    const out = hook.stdout.toString();
    const err = hook.stderr.toString();
    expect(hook.exitCode, out + err).toBe(0);
    expect(err).toBe("");
    expect(JSON.parse(out)).toEqual({
      hookSpecificOutput: {
        hookEventName: "SessionStart",
        additionalContext: expect.stringContaining(id),
      },
    });
    expect(s.ok([s.forge, "ledger", "status", "--task", id, "--json"])).toBe(before);

    const canonical = s.ok([s.forge, "ledger", "waiver", "list", "--task", id]);
    expect(JSON.parse(canonical)).toEqual([]);
    expect(s.ok([s.forge, "waiver", "list", "--task", id])).toBe(canonical);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("runtime parameter errors preserve JSON output and identify missing values", () => {
  const instance = sandbox();
  try {
    const missingPrimitive = instance.run([bootstrap, "rt", "--env", "qa", "--json"]);
    expect(missingPrimitive.code).toBe(1);
    expect(JSON.parse(missingPrimitive.out)).toMatchObject({
      primitive: null,
      ok: false,
      error: "parameter",
    });
    const missingValue = instance.run([bootstrap, "rt", "logs", "--env", "--grep", "text", "--json"]);
    expect(missingValue.code).toBe(1);
    expect(JSON.parse(missingValue.out).warnings[0]).toContain("--env requires a value");
  } finally {
    instance.cleanup();
  }
});
