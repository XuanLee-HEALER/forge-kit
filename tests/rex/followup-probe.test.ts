import { expect, test } from "bun:test";
import { join } from "node:path";
import { setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";

function mockRex(f: RexFixture, mode: string) {
  const lua = Bun.which("lua");
  if (!lua) throw new Error("Lua is required to test the installed Rex Actions");
  const harness = join(import.meta.dir, "followup-probe.lua");
  f.env.REX_BLOCK = "fixture-block";
  f.setMock(`
    if (args[0] === '--version') console.log('Rex 1.0.1 rev 31');
    else if (args[0] === 'whoami') console.log(JSON.stringify({api_revision:31,block_id:'fixture-block'}));
    else if (args[0] === 'do') {
      const payload = JSON.parse(args[args.indexOf('--args')+1]);
      if (!payload.probe) process.exit(7);
      const result = Bun.spawnSync(${JSON.stringify([lua, harness, f.config, f.work, mode])}, {env:process.env});
      process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode);
    } else process.exit(1);
  `);
}

test("R3 / T02-2: a loaded Action reporting failure stays failed in status, doctor and ask", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    f.install();
    mockRex(f, "no-forge");
    const expected = {
      api: { revision: 31, custom_ui: true },
      managed: { complete: true },
      ask_available: false,
      reason: "failed",
    };
    expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject(expected);
    expect(JSON.parse(f.ok("doctor", "--json")).rex).toMatchObject(expected);
    const answer = f.call("ask", "--title", "Fixture question", "--json");
    expect(answer.code).toBe(1);
    expect(JSON.parse(answer.out)).toMatchObject({
      status: "failed",
      interrupted_question_id: "question",
      answers: {},
      detail: "Cannot resolve the originating workbench.",
    });
  } finally {
    f.cleanup();
  }
});

test("R4 / T02-4: observed unsupported client roster restores fallback until a client change", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    f.install();
    for (const mode of ["unsupported", "mixed"]) {
      mockRex(f, mode);
      expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject({
        ask_available: mode === "mixed",
        reason: mode === "mixed" ? "available" : "unsupported",
        api: { custom_ui: true },
      });
      for (const tool_name of ["request_user_input", "request_user_input_async"]) {
        const result = Bun.spawnSync([process.execPath, cli, "guard"], {
          cwd: f.work,
          env: f.env,
          stdin: Buffer.from(
            JSON.stringify({
              hook_event_name: "PreToolUse",
              cwd: f.work,
              tool_name,
              tool_input: {},
            }),
          ),
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const out = result.stdout.toString().trim();
        if (mode === "mixed") expect(JSON.parse(out).hookSpecificOutput.permissionDecision).toBe("deny");
        else expect(out).toBe("");
      }
    }
  } finally {
    f.cleanup();
  }
});
