import { expect, test } from "bun:test";
import { join } from "node:path";
import { setupWorkbench } from "./approval-fixture";
import { cli, rexFixture, type RexFixture } from "./fixture";

function mockRex(f: RexFixture, history: string) {
  const lua = Bun.which("lua");
  if (!lua) throw new Error("Lua is required to test installed Rex Actions");
  f.env.REX_BLOCK = "fixture-block";
  f.setMock(`
    if (args[0] === 'version') console.log('Rex 1.0.1 rev 31');
    else if (args[0] === 'whoami') console.log(JSON.stringify({api_revision:31,block_id:'fixture-block'}));
    else if (args[0] === 'do') {
      const payload = JSON.parse(args[args.indexOf('--args')+1]);
      if (${JSON.stringify(history)} === 'legacy' && payload.probe) {
        console.log(JSON.stringify({status:'available'}));
        process.exit(0);
      }
      const result = Bun.spawnSync(${JSON.stringify([lua, join(import.meta.dir, "capability-probe.lua"), f.config, f.work, history])}.concat(payload.probe ? 'probe' : 'ask'), {env:process.env});
      process.stdout.write(result.stdout); process.stderr.write(result.stderr); process.exit(result.exitCode);
    } else process.exit(1);
  `);
}

function guard(f: RexFixture, tool_name: string) {
  const result = Bun.spawnSync([process.execPath, cli, "guard"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({ hook_event_name: "PreToolUse", cwd: f.work, tool_name, tool_input: {} }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const out = result.stdout.toString().trim();
  return out ? JSON.parse(out) : null;
}

test("R4 / T02-4: only confirmed client capability blocks fallback tools", () => {
  const f = rexFixture();
  try {
    setupWorkbench(f);
    f.install();
    for (const [history, reason, available, attemptable] of [
      ["", "unverified", false, true],
      ["legacy", "unverified", false, true],
      ["unsupported", "unsupported", false, false],
      ["unsupported,version", "unverified", false, true],
      ["answer", "available", true, true],
      ["answer,version", "unverified", false, true],
      ["answer,list-fails", "unverified", false, true],
      ["answer,replace", "unverified", false, true],
      ["answer,mixed", "available", true, true],
      ["answer,unsupported", "unsupported", false, false],
      ["mixed,answer", "unverified", false, true],
      ["nested,answer", "available", true, true],
      ["nested,answer,nested-change", "unverified", false, true],
      ["nested,answer,nested-change,answer", "available", true, true],
      ["conflict,answer,nested-change", "available", true, true],
      ["conflict,answer,nested-change,version", "unverified", false, true],
      ["conflict,answer,nested-change,version,answer", "available", true, true],
      ["invalid,answer", "unverified", false, true],
      ["missing-id,answer", "unverified", false, true],
      ["duplicate,answer", "unverified", false, true],
      ["answer,lost", "no_client", false, false],
    ] as const) {
      mockRex(f, history);
      const expected = { reason, ask_available: available, ask_attemptable: attemptable };
      expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject(expected);
      for (const tool of ["request_user_input", "request_user_input_async"]) {
        const result = guard(f, tool);
        if (available) {
          expect(result?.hookSpecificOutput.permissionDecision).toBe("deny");
          expect(JSON.stringify(result)).toContain("forge ask");
        } else expect(result).toBeNull();
      }
      if (history === "") {
        expect(JSON.parse(f.ok("doctor", "--json")).rex).toMatchObject(expected);
        expect(
          JSON.parse(f.ok("ask", "--title", "Fixture question", "--timeout", "1", "--json")),
        ).toMatchObject({
          status: "answered",
          answers: { question: { kind: "text", text: "fixture answer" } },
        });
      }
    }
  } finally {
    f.cleanup();
  }
}, 90_000);
