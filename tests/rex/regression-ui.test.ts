import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";

const harness = join(import.meta.dir, "regression-ui.lua");

function luaArguments(f: RexFixture) {
  const lua = Bun.which("lua");
  if (!lua) throw new Error("Lua is required to test the installed Rex Actions");
  return [lua, harness, f.config, f.work];
}

test("F0 / T01-2, T02-1, T04-1: every interactive Action can ask outside protected Lua calls", () => {
  const f = rexFixture();
  try {
    f.install();
    const response = f.run([...luaArguments(f), "modal"]);
    expect(response.code, response.err + response.out).toBe(0);
    expect(response.out.trim()).toBe("modal-ok");
  } finally {
    f.cleanup();
  }
});

function mockRex(f: RexFixture, mode: string) {
  f.env.REX_BLOCK = "fixture-block";
  f.setMock(`
    if (args[0] === '--version') console.log('Rex 1.0.1 rev 31');
    else if (args[0] === 'whoami') console.log(JSON.stringify({api_revision:31,block_id:'fixture-block'}));
    else if (args[0] === 'do') {
      const payload = JSON.parse(args[args.indexOf('--args')+1]);
      if (payload.probe) {
        if (![ ${JSON.stringify(f.work)}, ${JSON.stringify(realpathSync(f.work))} ].includes(payload.cwd)) process.exit(7);
        const result = Bun.spawnSync(${JSON.stringify([...luaArguments(f), mode])}, {env:process.env});
        process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode);
      }
      const timeoutIndex = args.indexOf('--timeout');
      const requested = timeoutIndex < 0 ? 10000 : Number(args[timeoutIndex+1].replace(/ms$/, ''));
      if (requested <= payload.timeout*1000) process.exit(6);
      console.log(JSON.stringify({status:"answered",answer:{kind:"text",text:"fixture answer"}}));
    } else process.exit(1);
  `);
}

test("F6 / T02-4: a disconnected client or unavailable Forge companion preserves both fallback tools", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    f.install();
    const guard = (tool_name: string) => {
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
      return out ? JSON.parse(out) : null;
    };
    const tools = ["request_user_input", "request_user_input_async"];
    for (const mode of ["disconnected", "no-forge"]) {
      mockRex(f, mode);
      expect(tools.map(guard)).toEqual([null, null]);
      const status = JSON.parse(f.ok("rex", "status", "--json"));
      expect(status.ask_available).toBe(false);
    }
    mockRex(f, "connected");
    for (const tool of tools) {
      expect(guard(tool)?.hookSpecificOutput.permissionDecision).toBe("deny");
    }
  } finally {
    f.cleanup();
  }
});

test("F7 / T02-1: request deadline exceeds the duration allowed for a late UI answer", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    f.install();
    mockRex(f, "connected");
    const answer = JSON.parse(f.ok("ask", "--title", "Fixture question", "--timeout", "120", "--json"));
    expect(answer).toMatchObject({
      status: "answered",
      answers: { question: { kind: "text", text: "fixture answer" } },
    });
    const invocation = f.calls().find((args) => args[0] === "do" && args[1] === "forge_ask_input");
    expect(invocation).toBeDefined();
    const index = invocation!.indexOf("--timeout");
    expect(index).toBeGreaterThan(-1);
    expect(Number(invocation![index + 1].replace(/ms$/, ""))).toBeGreaterThan(120_000);
  } finally {
    f.cleanup();
  }
});
