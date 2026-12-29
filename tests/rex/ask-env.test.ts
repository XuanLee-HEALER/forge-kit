import { expect, test } from "bun:test";
import { join } from "node:path";
import { cli, rexFixture, type RexFixture } from "./fixture";

const choice = ["--title", "Choose", "--options", '[{"label":"OK"}]'];
const text = ["--title", "Describe"];
const wizard = [
  "--questions",
  JSON.stringify({
    questions: [
      { id: "first", question: "Pick", multiple: true, options: [{ label: "OK" }] },
      { id: "second", question: "Describe" },
    ],
  }),
];

function ready(f: RexFixture) {
  f.install();
  f.env.REX_BLOCK = "fixture-block";
  f.env.REX_SESSION = "fixture-session";
  f.setMock(`
    if (args[0] === "version") console.log("Rex 1.0.1 rev 31");
    else if (args[0] === "whoami") console.log(JSON.stringify({api_revision:31,block_id:"fixture-block"}));
    else if (args[0] === "do") {
      const payload = JSON.parse(args[args.indexOf("--args")+1]);
      if (payload.probe) console.log(JSON.stringify({status:"available",client_verified:true,revision:31}));
      else console.log(JSON.stringify({status:"answered",answer:args[1] === "forge_ask_pick" ? {kind:"option",option_id:"1"} : {kind:"text",text:"fixture answer"}}));
    } else process.exit(1);
  `);
}

function status(f: RexFixture) {
  return JSON.parse(f.ok("rex", "status", "--json"));
}

function noAsk(f: RexFixture) {
  expect(f.calls().filter((args) => args.some((arg) => /^forge_ask_(pick|input)$/.test(arg)))).toEqual([]);
}

function guard(f: RexFixture, tool_name: string, tool_input = {}) {
  const p = Bun.spawnSync([process.execPath, cli, "guard"], {
    cwd: f.work,
    env: f.env,
    timeout: 5000,
    stdin: Buffer.from(JSON.stringify({ hook_event_name: "PreToolUse", cwd: f.work, tool_name, tool_input })),
  });
  expect(p.exitCode, p.stderr.toString()).toBe(0);
  return p.stdout.toString().trim() ? JSON.parse(p.stdout.toString()) : null;
}

test("T01 / T02 disabled values suppress only the ask probe and default values preserve it", () => {
  const f = rexFixture();
  try {
    ready(f);
    const baseline = status(f);
    expect(baseline).toMatchObject({
      in_rex: true,
      api: { revision: 31, custom_ui: true },
      ask_available: true,
      ask_attemptable: true,
      reason: "available",
    });
    for (const value of [undefined, "", " \t ", "on", "falsex", "00"]) {
      if (value === undefined) delete f.env.FORGE_REX_ASK;
      else f.env.FORGE_REX_ASK = value;
      f.clearCalls();
      expect(status(f)).toEqual(baseline);
      expect(f.calls().some((args) => args.includes("forge_ask_pick"))).toBe(true);
    }
    delete f.env.FORGE_REX_ASK;
    f.clearCalls();
    const sessions = f.call("rex", "sessions", "--json");
    const calls = f.calls();
    for (const value of ["off", " 0 ", " FaLsE\t"]) {
      f.env.FORGE_REX_ASK = value;
      f.clearCalls();
      expect(status(f)).toEqual({
        ...baseline,
        ask_available: false,
        ask_attemptable: false,
        reason: "disabled",
      });
      noAsk(f);
    }
    f.clearCalls();
    expect(f.call("rex", "sessions", "--json")).toEqual(sessions);
    expect(f.calls()).toEqual(calls);
    delete f.env.REX_BLOCK;
    delete f.env.REX_SESSION;
    f.clearCalls();
    expect(status(f)).toMatchObject({
      in_rex: false,
      cli: baseline.cli,
      api: baseline.api,
      managed: baseline.managed,
      ask_attemptable: false,
      ask_available: false,
      reason: "disabled",
    });
    noAsk(f);
    for (const value of [undefined, "falsex"]) {
      f.env.REX_BLOCK = "fixture-block";
      if (value === undefined) delete f.env.FORGE_REX_ASK;
      else f.env.FORGE_REX_ASK = value;
      expect(JSON.parse(f.ok("ask", "--json", ...choice))).toMatchObject({
        status: "answered",
        answers: { question: { kind: "option", option_id: "1", label: "OK" } },
      });
      expect(JSON.parse(f.ok("ask", "--json", ...text))).toMatchObject({
        status: "answered",
        answers: { question: { kind: "text", text: "fixture answer" } },
      });
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T03 disabled ask permits native fallback tools while retaining unrelated Guard rules", () => {
  const f = rexFixture();
  try {
    f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
    ready(f);
    for (const tool of ["request_user_input", "request_user_input_async"]) {
      expect(guard(f, tool)?.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(JSON.stringify(guard(f, tool))).toContain("forge ask");
    }
    const protectedInput = { command: "git push --force origin main" };
    const baseline = guard(f, "Bash", protectedInput);
    expect(baseline?.hookSpecificOutput.permissionDecision).toBe("deny");
    f.env.FORGE_REX_ASK = "off";
    f.clearCalls();
    for (const tool of ["request_user_input", "request_user_input_async"]) expect(guard(f, tool)).toBeNull();
    expect(guard(f, "Bash", protectedInput)).toEqual(baseline);
    noAsk(f);
    f.clearCalls();
    const direct = f.run([
      process.execPath,
      "-e",
      `import {rexAskAvailable} from ${JSON.stringify(join(import.meta.dir, "../../src/rex/status.ts"))}; console.log(rexAskAvailable(Date.now()+2000,process.cwd()));`,
    ]);
    expect(direct).toEqual({ code: 0, out: "false\n", err: "" });
    expect(f.calls()).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("T04 / T05 disabled ask rejects valid requests promptly and keeps argument validation", () => {
  const f = rexFixture();
  try {
    ready(f);
    const invalid = [
      [],
      ["--title", "x", "--options", "{"],
      ["--questions", '{"questions":[{"id":"x","question":"one"},{"id":"x","question":"two"}]}'],
      ["--title", "x", "--timeout", "3601"],
    ];
    const baseline = invalid.map((args) => f.call("ask", "--json", ...args));
    f.env.FORGE_REX_ASK = "off";
    f.clearCalls();
    for (const [args, id] of [
      [choice, "question"],
      [text, "question"],
      [wizard, "first"],
    ] as const) {
      const p = Bun.spawnSync([process.execPath, cli, "ask", "--json", ...args], {
        cwd: f.work,
        env: f.env,
        timeout: 5000,
      });
      expect(p.exitCode, p.stderr.toString()).toBe(1);
      expect(JSON.parse(p.stdout.toString())).toEqual({
        status: "no_client",
        answers: {},
        interrupted_question_id: id,
        detail: "disabled",
      });
      expect(p.stderr.toString()).toMatch(/chat|dialog|native/i);
      expect(p.stderr.toString()).not.toContain("\x1b]7501;");
    }
    // Use an exclusive script PTY with a fake Rex to detect even direct blocked/clear frames.
    const tty = Bun.spawnSync(
      ["/usr/bin/script", "-q", "/dev/null", process.execPath, cli, "ask", "--json", ...choice],
      {
        cwd: f.work,
        env: f.env,
        timeout: 5000,
      },
    );
    expect(tty.stdout.toString() + tty.stderr.toString()).not.toContain("\x1b]7501;");
    expect(tty.stdout.toString() + tty.stderr.toString()).toContain('"detail":"disabled"');
    for (let i = 0; i < invalid.length; i++) {
      expect(baseline[i].code).not.toBe(0);
      expect(f.call("ask", "--json", ...invalid[i])).toEqual(baseline[i]);
    }
    noAsk(f);
  } finally {
    f.cleanup();
  }
});
