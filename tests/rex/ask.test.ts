import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";
import { cli, rexFixture, type RexFixture } from "./fixture";
import { setupWorkbench } from "./approval-fixture";
import { daemonPs, directPs, panePid, row, stamp, terminal } from "./runtime-fixture";

const options = [
  { id: "a", label: "Alpha", description: "First option" },
  { id: "b", label: "Beta", description: "Second option" },
];
const questions = [
  { id: "single", header: "Single", question: "Choose one", options },
  { id: "multiple", question: "Choose many", options, multiple: true },
  { id: "custom", question: "Choose or specify", options, allow_other: true },
  { id: "text", question: "Describe the answer", placeholder: "Type here" },
];

function useLua(f: RexFixture, replies: Record<string, unknown>, verified = false, otherRoot?: string) {
  const lua = Bun.which("lua");
  if (!lua) throw new Error("Rex Action tests require Lua");
  const events = join(f.root, "ui.jsonl");
  const input = join(f.root, "input.lua");
  const harness = join(kit, "tests/rex/lua-ask-harness.lua");
  writeFileSync(events, "");
  f.env.REX_BLOCK = "fixture-pane";
  f.setMock(`
    import { writeFileSync } from "node:fs";
    const serialize = (v: any): string => {
      if (v === null || v === undefined) return 'nil';
      if (typeof v === 'string') return JSON.stringify(v);
      if (typeof v !== 'object') return String(v);
      return '{' + (Array.isArray(v) ? v.map(serialize) : Object.entries(v).map(([k,val]) => '['+serialize(k)+']='+serialize(val))).join(',') + '}';
    };
    if (args[0] === 'version') console.log('Rex 1.0.1 rev 31');
    else if (args[0] === 'whoami') console.log(JSON.stringify({api_revision:31,block_id:'fixture-pane'}));
    else if (args[0] === 'block' && args[1] === 'call' && args[2] === '-b') {
      if (args[4] === 'pwd') console.log(JSON.stringify({cwd:${JSON.stringify(otherRoot ?? f.work)}}));
      else if (args[4] === 'process') console.log("{}");
      else process.exit(1);
    }
    else if (args[0] === 'do') {
      const action = args[1];
      const payload = JSON.parse(args[args.indexOf('--args') + 1]);
      const reply = (${JSON.stringify(replies)})[payload.question?.id] ?? {};
      writeFileSync(${JSON.stringify(input)}, 'return ' + serialize({args:payload,reply,verified:${verified}, cli:${Boolean(otherRoot)}, block:args.includes("--block")?args[args.indexOf("--block")+1]:null}));
      const result = Bun.spawnSync([${JSON.stringify(lua)}, ${JSON.stringify(harness)}, ${JSON.stringify(f.config)}, ${JSON.stringify(events)}, action, ${JSON.stringify(input)}]);
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      process.exit(result.exitCode);
    } else if (args.join(' ') !== 'config reload') process.exit(1);
  `);
  return () =>
    readFileSync(events, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
}

function ask(f: RexFixture, list = questions) {
  const result = f.call(
    "ask",
    "--questions",
    JSON.stringify({ questions: list }),
    "--json",
    "--timeout",
    "1",
  );
  return { ...result, json: JSON.parse(result.out) };
}

test("T02-1 installed Lua wizard displays every question and preserves answer modes", () => {
  const f = rexFixture();
  try {
    f.install();
    const events = useLua(f, {
      single: { value: "b" },
      multiple: { value: ["a", "b"] },
      custom: { value: { text: "Custom answer" } },
      text: { value: "Free answer" },
      question: { value: "a" },
    });
    const result = ask(f);
    expect(result.code, result.err + result.out + JSON.stringify(events())).toBe(0);
    expect(result.json).toMatchObject({
      status: "answered",
      answers: {
        single: { kind: "option", option_id: "b", label: "Beta" },
        multiple: { kind: "options", option_ids: ["a", "b"], labels: ["Alpha", "Beta"] },
        custom: { kind: "other", text: "Custom answer" },
        text: { kind: "text", text: "Free answer" },
      },
    });
    const ui = events();
    expect(ui.map((event) => event.kind)).toEqual(["pick", "pick", "pick", "input"]);
    for (let i = 0; i < 4; i++) expect(ui[i].options.title).toContain(questions[i].question);
    expect(ui[0].options.items).toEqual([
      { id: "a", title: "Alpha", subtitle: "First option" },
      { id: "b", title: "Beta", subtitle: "Second option" },
    ]);
    expect(ui[1].options.multiple).toBe(true);
    expect(ui[2].options.allow_other).toBe(true);
    expect(ui[3].options.placeholder).toBe("Type here");
    expect(
      JSON.parse(f.ok("ask", "--title", "Single question", "--options", JSON.stringify(options), "--json"))
        .answers.question,
    ).toMatchObject({ kind: "option", option_id: "a" });
    useLua(f, { question: { value: "确认规格 fixture-task" } });
    expect(JSON.parse(f.ok("ask", "--title", "Text", "--json")).answers.question).toEqual({
      kind: "text",
      text: "确认规格 fixture-task",
    });
    expect(existsSync(join(f.work, ".workbench", "ledger.sqlite"))).toBe(false);
  } finally {
    f.cleanup();
  }
});

test("T02-2 partial wizard termination exposes the failing question and can recover", () => {
  const f = rexFixture();
  try {
    f.install();
    for (const status of ["cancelled", "timeout", "no_client", "unsupported", "busy", "failed"]) {
      const events = useLua(f, { single: { value: "a" }, multiple: { status } });
      const result = ask(f);
      expect(result.json.status).toBe(status);
      expect(result.json.interrupted_question_id).toBe("multiple");
      expect(Object.keys(result.json.answers)).toEqual(["single"]);
      expect(events()).toHaveLength(2);
      expect(result.err).toMatch(/retry|chat|available/i);
    }
    useLua(f, { single: { value: "a" } });
    delete f.env.REX_BLOCK;
    const started = performance.now();
    expect(ask(f).json.status).toBe("no_client");
    expect(performance.now() - started).toBeLessThan(4000);
    f.env.REX_BLOCK = "fixture-pane";
    expect(ask(f, [questions[0]]).json.status).toBe("answered");
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T02-3 invalid multiple and allow_other combinations never invoke UI", () => {
  const f = rexFixture();
  try {
    f.install();
    const events = useLua(f, {});
    const result = f.call(
      "ask",
      "--questions",
      JSON.stringify({ questions: [{ ...questions[1], allow_other: true }] }),
      "--json",
    );
    expect(result.code).not.toBe(0);
    expect(result.err + result.out).toMatch(/multiple|allow_other|allow.other/i);
    expect(events()).toEqual([]);
    expect(f.calls().filter((args) => args[0] === "do")).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("T02-4 Guard tool choice follows available native UI without changing baseline protection", () => {
  const f = rexFixture();
  try {
    f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
    const guard = (tool_name: string, tool_input: Record<string, unknown>) => {
      const p = Bun.spawnSync([process.execPath, cli, "guard"], {
        cwd: f.work,
        env: f.env,
        stdin: Buffer.from(
          JSON.stringify({ hook_event_name: "PreToolUse", cwd: f.work, tool_name, tool_input }),
        ),
      });
      expect(p.exitCode, p.stderr.toString()).toBe(0);
      return p.stdout.toString().trim() ? JSON.parse(p.stdout.toString()) : null;
    };
    const tools = ["request_user_input", "request_user_input_async"];
    useLua(f, {}, true);
    expect(tools.map((tool) => guard(tool, { questions }))).toEqual([null, null]);
    f.install();
    for (const tool of tools) {
      const verdict = guard(tool, { questions });
      expect(verdict.hookSpecificOutput.permissionDecision).toBe("deny");
      expect(JSON.stringify(verdict)).toContain("forge ask");
    }
    delete f.env.REX_BLOCK;
    expect(tools.map((tool) => guard(tool, { questions }))).toEqual([null, null]);
    f.env.REX_BLOCK = "fixture-pane";
    f.setMock(
      `if (args[0] === "version") console.log("Rex rev 16"); else if (args[0] === "whoami") console.log('{"api_revision":16}'); else process.exit(1);`,
    );
    expect(tools.map((tool) => guard(tool, { questions }))).toEqual([null, null]);
    const protectedCall = guard("Bash", { command: "git push --force origin main" });
    expect(protectedCall.hookSpecificOutput.permissionDecision).toBe("deny");
  } finally {
    f.cleanup();
  }
});

function protocol(output: string) {
  const pattern = new RegExp("\\x1b\\]7501;([^\\x1b]*)\\x1b\\\\", "g");
  return [...output.matchAll(pattern)].map((match) => match[1]);
}

test("T05-1/2 Rex TTY reports waiting and clears every answer termination; no machine-output pollution", () => {
  const f = rexFixture();
  try {
    f.install();
    const command = [
      process.execPath,
      cli,
      "ask",
      "--questions",
      JSON.stringify({ questions: [questions[0]] }),
      "--json",
      "--timeout",
      "1",
    ];
    for (const status of ["answered", "cancelled", "timeout", "failed"]) {
      useLua(f, { single: status === "answered" ? { value: "a" } : { status } });
      const tty = f.run(["/usr/bin/script", "-q", "/dev/null", ...command]);
      const frames = protocol(tty.out + tty.err);
      expect(frames).toHaveLength(2);
      expect(frames[0]).toMatch(/^state=blocked:kind=question:app=forge:msg=[A-Za-z0-9+/]+={0,2}$/);
      const decoded = Buffer.from(frames[0].split("msg=")[1], "base64").toString();
      expect(decoded).toMatch(/answer/i);
      expect([...decoded].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)).toBe(true);
      expect(frames[1]).toMatch(/^state=(clear|working):app=forge$/);
      const piped = f.run(command);
      expect(protocol(piped.out + piped.err)).toEqual([]);
      expect(JSON.parse(piped.out).status).toBe(status);
    }
    useLua(f, { single: { value: "a" } });
    f.env.CI = "true";
    const ci = f.run(["/usr/bin/script", "-q", "/dev/null", ...command]);
    expect(protocol(ci.out + ci.err)).toEqual([]);
    delete f.env.CI;
    delete f.env.REX_BLOCK;
    const ordinary = f.run(["/usr/bin/script", "-q", "/dev/null", ...command]);
    expect(protocol(ordinary.out + ordinary.err)).toEqual([]);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T02-5 distributed guidance keeps ordinary questions and human authorization separate", () => {
  for (const path of [
    "core/AGENTS.md",
    ...["grill", "feature", "bugfix", "subtask", "ship", "review"].map(
      (skill) => `core/.agents/skills/${skill}/SKILL.md`,
    ),
  ]) {
    const body = readFileSync(join(kit, path), "utf8");
    expect(body).toContain("forge ask");
    expect(body).toContain("answered");
    expect(body).toContain("request_user_input");
    expect(body).toContain("request_user_input_async");
    expect(body).toMatch(/审批短语[^\n]*(主会话|操作者)/);
    expect(body).toMatch(/审批短语[^\n]*(禁用|人工)/);
    expect(body).toMatch(/见证/);
  }
});

test("T27/T28 Guard returns decisions without permission waiting; approval and prompt notifications remain", () => {
  const f = rexFixture();
  try {
    f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
    f.env.REX_BLOCK = "fixture-pane";
    const tty = (...args: string[]) => f.run(["/usr/bin/script", "-q", "/dev/null", ...args]);
    const approval = tty(
      process.execPath,
      cli,
      "guard",
      "break-glass",
      "prepare",
      "--reason",
      "Fixture \u001b waiting token=fixture-sensitive-value",
    );
    expect(approval.code).toBe(0);
    const permission = /^state=blocked:kind=permission:app=forge:msg=([A-Za-z0-9+/]+={0,2})$/;
    const frames = protocol(approval.out + approval.err);
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatch(permission);
    const decoded = Buffer.from(frames[0].match(permission)![1], "base64").toString();
    expect(decoded).not.toContain("fixture-sensitive-value");
    expect([...decoded].every((char) => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127)).toBe(true);
    const runHook = (verb: string, payload: Record<string, unknown>) => {
      const data = f.privateFile("hook-payload.json", JSON.stringify({ cwd: f.work, ...payload }));
      return tty("/bin/sh", "-c", 'exec "$1" "$2" "$3" < "$4"', "fixture", process.execPath, cli, verb, data);
    };
    const guard = runHook("guard", {
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: "git push --force origin main" },
    });
    expect(guard.code).toBe(0);
    expect(guard.out).toContain("deny");
    expect(protocol(guard.out + guard.err)).toEqual([]);
    const checkGuard = (command: string, reason?: RegExp) => {
      const data = f.privateFile(
        "guard-input.json",
        JSON.stringify({
          cwd: f.work,
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
        }),
      );
      const output = f.privateFile("guard-output.json", "");
      const outcome = tty(
        "/bin/sh",
        "-c",
        'exec "$1" "$2" guard < "$3" > "$4"',
        "fixture",
        process.execPath,
        cli,
        data,
        output,
      );
      expect(outcome.code, outcome.out + outcome.err).toBe(0);
      expect(outcome.out + outcome.err).not.toContain("\x1b]7501;");
      // BSD script may echo the terminal end-of-input character.
      expect(outcome.out.replace(/\^D\x08\x08/g, "")).toBe("");
      expect(outcome.err).toBe("");
      const stdout = readFileSync(output, "utf8");
      if (reason) {
        expect(JSON.parse(stdout)).toMatchObject({
          hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny" },
        });
        expect(JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason).toMatch(reason);
      } else expect(stdout).toBe("");
    };
    checkGuard("printf fixture");
    checkGuard("git push --force origin main", /强推|force|保险丝/i);
    mkdirSync(join(f.work, ".workbench/sync-journal"));
    checkGuard("printf fixture", /工作台迁移未完成/);
    rmSync(join(f.work, ".workbench/sync-journal"), { recursive: true });
    const config = f.read(".workbench/workbench.yaml");
    f.privateFile(".workbench/workbench.yaml", config + "guard: false\n");
    checkGuard("printf fixture", /安全守卫执行异常.*guard must be a mapping/);
    f.privateFile(".workbench/workbench.yaml", config);
    const preload = f.privateFile(
      "guard-stall.ts",
      'if (process.argv.includes("--evaluate")) Bun.sleepSync(9000);',
    );
    const originalOptions = f.env.BUN_OPTIONS;
    f.env.BUN_OPTIONS = originalOptions + " --preload=" + preload;
    checkGuard("printf fixture", /安全守卫检查超时/);
    f.env.BUN_OPTIONS = originalOptions;
    checkGuard("printf fixture");
    const input = runHook("ledger-hook", {
      hook_event_name: "UserPromptSubmit",
      session_id: "fixture-session",
      prompt: "ordinary input",
    });
    expect(input.code).toBe(0);
    expect(protocol(input.out + input.err)).toContain("state=working:app=forge");
  } finally {
    f.cleanup();
  }
}, 30_000);

test("T05-2 simulated TTY write failure preserves answer JSON and allows retry", () => {
  const f = rexFixture();
  try {
    f.install();
    useLua(f, { single: { value: "a" } });
    const preload = f.privateFile(
      "tty-fault.ts",
      `import * as fs from "node:fs"; import { mock } from "bun:test";
      const original = fs.writeSync; mock.module("node:fs", () => ({ ...fs, writeSync: (fd: number, value: unknown, ...args: unknown[]) => {
        if (fd === 2 && String(value).includes("7501")) { fs.appendFileSync(process.env.REX_FAULT_LOG!, "failed\\n"); throw new Error("fixture notification failure"); }
        return (original as Function)(fd, value, ...args);
      }}));`,
    );
    f.env.REX_FAULT_OUT = join(f.root, "fault-output.json");
    f.env.REX_FAULT_LOG = join(f.root, "fault-log");
    const normal = ask(f, [questions[0]]);
    const fault = f.run([
      "/usr/bin/script",
      "-q",
      "/dev/null",
      "/bin/sh",
      "-c",
      'exec "$@" > "$REX_FAULT_OUT"',
      "fixture",
      process.execPath,
      "--preload",
      preload,
      cli,
      "ask",
      "--questions",
      JSON.stringify({ questions: [questions[0]] }),
      "--json",
      "--timeout",
      "1",
    ]);
    expect(fault.code, fault.out + fault.err).toBe(normal.code);
    expect(protocol(fault.out + fault.err)).toEqual([]);
    expect(JSON.parse(readFileSync(f.env.REX_FAULT_OUT, "utf8"))).toEqual(normal.json);
    expect(readFileSync(f.env.REX_FAULT_LOG, "utf8").trim().split("\n")).toHaveLength(2);
    expect(ask(f, [questions[0]]).json).toEqual(normal.json);
  } finally {
    f.cleanup();
  }
});

test("runtime T07: local questions in a daemon or wrong pane omit inherited block and never write terminal", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    f.install();
    for (const mode of ["wrong-root", "outside-workbench", "daemon", "daemon-missing"]) {
      const events = useLua(
        f,
        { single: { value: "a" }, text: { value: "local answer" } },
        false,
        mode === "outside-workbench" ? f.home : other.work,
      );
      f.env.REX_BLOCK = "fixture-pane";
      if (mode.includes("daemon")) daemonPs(f);
      else directPs(f);
      if (mode === "daemon-missing") delete f.env.REX_BLOCK;
      f.clearCalls();
      const count = events().length;
      expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject({
        ask_attemptable: true,
        ask_available: false,
      });
      expect(events()).toHaveLength(count);
      const result = ask(f, [questions[0], questions[3]]);
      expect(result.json).toMatchObject({
        status: "answered",
        answers: {
          single: { kind: "option", option_id: "a" },
          text: { kind: "text", text: "local answer" },
        },
      });
      expect(
        events()
          .slice(count)
          .map((event) => event.kind),
      ).toEqual(["pick", "input"]);
      const calls = f.calls().filter((args) => args[0] === "do");
      expect(calls.map((args) => args[1])).toContain("forge_ask_pick");
      expect(calls.map((args) => args[1])).toContain("forge_ask_input");
      expect(calls.every((args) => !args.includes("--block"))).toBe(true);
      expect(f.calls().some((args) => args.includes("write"))).toBe(false);
    }
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 30_000);

test("runtime wiring: daemon questions explicitly target the unique live pane across sessions", () => {
  const f = rexFixture();
  const other = rexFixture();
  try {
    setupWorkbench(f);
    setupWorkbench(other);
    f.install();
    const root = realpathSync(f.work);
    const candidate = panePid + 10;
    const second = panePid + 11;
    daemonPs(f, [
      row(candidate, 1, "ttys111", "/fixture/codex"),
      row(second, 1, "ttys222", "/fixture/codex"),
    ]);
    const registryDir = join(f.env.XDG_DATA_HOME, "forge-kit");
    mkdirSync(registryDir, { mode: 0o700 });
    const registry = join(registryDir, "sessions.jsonl");
    const registered =
      JSON.stringify({
        session_id: "registered-codex-session",
        name: "fixture-desk-0001-01",
        started_at: "2026-12-26T00:01:00Z",
        cwd: root,
        workbench_root: root,
        block_id: "actual-pane",
        process: { pid: candidate, tty: "ttys111", started: stamp },
      }) + "\n";
    writeFileSync(registry, registered, { mode: 0o600 });
    f.env.REX_BLOCK = "stale-pane";
    f.env.REX_SESSION = "stale-session";
    const lua = Bun.which("lua");
    if (!lua) throw new Error("Rex Action tests require Lua");
    const harness = join(import.meta.dir, "lua-ask-harness.lua");
    const events = join(f.root, "wiring-ui.jsonl");
    const input = join(f.root, "wiring-input.lua");
    for (const mode of ["unique", "zero", "multiple", "enumeration-failure", "unique"]) {
      writeFileSync(events, "");
      f.setMock(`
        import { writeFileSync } from "node:fs";
        const serialize = (v: any): string => {
          if (v === null || v === undefined) return 'nil';
          if (typeof v === 'string') return JSON.stringify(v);
          if (typeof v !== 'object') return String(v);
          return '{' + (Array.isArray(v) ? v.map(serialize) : Object.entries(v).map(([k,val]) => '['+serialize(k)+']='+serialize(val))).join(',') + '}';
        };
        const mode = ${JSON.stringify(mode)};
        if (args.join(" ") === "version") console.log("Rex 1.0.1\\nAPI revision: 31");
        else if (args.join(" ") === "whoami --json") console.log(JSON.stringify({api_revision:31,block_id:"stale-pane"}));
        else if (args.join(" ") === "session list --json") console.log(JSON.stringify({sessions:[{session_id:"stale-session"},{session_id:"actual-session"}]}));
        else if (args.join(" ") === "-s stale-session block list --json") console.log(JSON.stringify({blocks:[{block_id:"stale-pane",window_id:"old-window"}]}));
        else if (args.join(" ") === "-s actual-session block list --json") {
          if(mode === "enumeration-failure") process.exit(1);
          console.log(JSON.stringify({blocks:[{block_id:"actual-pane",window_id:"actual-window"}]}));
        } else if (args.join(" ") === "block call -s stale-session -b stale-pane process") {
          console.log(JSON.stringify(mode === "multiple" ? ${JSON.stringify(terminal(f, second))} : ${JSON.stringify(terminal(other, second))}));
        } else if (args.join(" ") === "block call -s actual-session -b actual-pane process") {
          console.log(JSON.stringify(mode === "zero" ? ${JSON.stringify(terminal(other, candidate))} : ${JSON.stringify(terminal(f, candidate))}));
        } else if (args[0] === "do" && args[2] === "--args" && args[4] === "--json") {
          const expected = mode === "unique" ? ["-s", "actual-session", "-b", "actual-pane"] : [];
          const payload = JSON.parse(args[3]);
          if(!payload.probe) expected.push("--timeout", "61000ms");
          if(JSON.stringify(args.slice(5)) !== JSON.stringify(expected)) process.exit(2);
          if(payload.cwd !== ${JSON.stringify(root)}) process.exit(3);
          if(args[1] !== "forge_ask_pick" && args[1] !== "forge_ask_input") process.exit(4);
          const reply = {value: args[1] === "forge_ask_pick" ? "a" : "local answer"};
          writeFileSync(${JSON.stringify(input)}, 'return ' + serialize({args:payload,reply,cli:mode!=="unique",block:mode==="unique"?"actual-pane":null, session:mode==="unique"?"actual-session":"stale-session"}));
          const result = Bun.spawnSync([${JSON.stringify(lua)}, ${JSON.stringify(harness)}, ${JSON.stringify(f.config)}, ${JSON.stringify(events)}, args[1], ${JSON.stringify(input)}]);
          process.stdout.write(result.stdout);
          process.stderr.write(result.stderr);
          process.exit(result.exitCode);
        } else process.exit(1);
      `);
      f.clearCalls();
      expect(JSON.parse(f.ok("rex", "status", "--json"))).toMatchObject({
        ask_attemptable: true,
        ask_available: false,
      });
      expect(readFileSync(events, "utf8")).toBe("");
      expect(ask(f, [questions[0], questions[3]]).json).toMatchObject({
        status: "answered",
        answers: {
          single: { kind: "option", option_id: "a" },
          text: { kind: "text", text: "local answer" },
        },
      });
      expect(
        readFileSync(events, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line).kind),
      ).toEqual(["pick", "input"]);
      const calls = f.calls();
      expect(calls).toContainEqual(["-s", "stale-session", "block", "list", "--json"]);
      expect(calls).toContainEqual(["-s", "actual-session", "block", "list", "--json"]);
      const actions = calls.filter((args) => args[0] === "do");
      expect(actions.map((args) => args[1])).toContain("forge_ask_pick");
      expect(actions.map((args) => args[1])).toContain("forge_ask_input");
      expect(actions.every((args) => !args.includes("--block"))).toBe(true);
      for (const args of actions) {
        const selectors = mode === "unique" ? ["-s", "actual-session", "-b", "actual-pane"] : [];
        if (!JSON.parse(args[3]).probe) selectors.push("--timeout", "61000ms");
        expect(args.slice(5)).toEqual(selectors);
      }
      expect(calls.some((args) => args.includes("write") || args.includes("rename"))).toBe(false);
      expect(readFileSync(registry, "utf8")).toBe(registered);
    }
  } finally {
    f.cleanup();
    other.cleanup();
  }
}, 30_000);
