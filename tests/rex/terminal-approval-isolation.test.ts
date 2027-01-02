import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parentSession } from "../ledger/parent-fixture";
import { openSpec } from "./approval-fixture";
import { cli, rexFixture } from "./fixture";
import { source, task, transferFixture } from "./relay-handoff-fixture";
import { panePid, parentPid, psTable, row } from "./runtime-fixture";

// All hooks, approvals and Rex observations in this test belong to the synthetic fixture.
test("direct terminal registration enables automation without changing native and manual approval boundaries", () => {
  const base = rexFixture();
  try {
    const f = transferFixture(base);
    const root = realpathSync(f.work);
    const statePath = join(f.env.XDG_DATA_HOME, "forge-kit", "approval-bindings.json");
    const bindings = () => (existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : []);
    const serverPid = panePid + 100;
    const processes = (terminalOnly: boolean) => {
      psTable(f, [
        row(parentPid, terminalOnly ? serverPid : 1, "ttys997", "/fixture/codex"),
        row(serverPid, 1, "??", "/fixture/rex", serverPid, -1),
        row(panePid, 1, "ttys998", "/fixture/codex"),
        row(panePid + 2, 1, "ttys996", "/fixture/codex"),
      ]);
    };
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: ["/fixture/codex", "--no-daemon"] });
    const script = readFileSync(f.script, "utf8");
    const next = 'else if (args.includes("pwd"))';
    expect(script.split(next)).toHaveLength(2);
    writeFileSync(
      f.script,
      script.replace(
        next,
        `else if (args.includes("input_mode")) output({ mode: "terminal" });\n    ${next}`,
      ),
    );
    const observations = JSON.stringify({
      process: { child: { pid: parentPid }, foreground: { pid: parentPid, cwd: root }, last_exit: null },
      pwd: { cwd: root },
      input_mode: { mode: "terminal" },
      rex_session_id: "fixture-terminal",
      origin: "palette",
    });
    const hook = (input: Record<string, unknown>) => {
      const result = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
        cwd: f.work,
        env: f.env,
        stdin: Buffer.from(JSON.stringify({ cwd: f.work, session_id: parentSession, ...input })),
        timeout: 15_000,
      });
      expect(result.exitCode).toBe(0);
    };
    const registeredSource = () => {
      const registry = readFileSync(f.registry, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      return registry.find((record) => record.session_id === parentSession);
    };
    const start = (terminalOnly: boolean) => {
      processes(terminalOnly);
      hook({ hook_event_name: "SessionStart", source: "startup" });
      expect(registeredSource()).toMatchObject({
        session_id: parentSession,
        block_id: source,
        process: f.sourceRecord.process,
      });
    };
    const identity = () => f.call("rex", "identity", "--block", source, "--observations", observations);
    const pending = (id: string) => {
      const reply = JSON.parse(f.ok("rex", "pending", "--json", "--session", parentSession));
      const item = reply.pending.find((entry: { id: string }) => entry.id === id);
      expect(item).toBeDefined();
      return item.fingerprint;
    };
    const prepare = (id: string, identityJson: string, fingerprint: string) =>
      f.call(
        "rex",
        "prepare-submit",
        "--identity",
        identityJson,
        "--observations",
        observations,
        "--kind",
        "spec",
        "--id",
        id,
        "--action",
        "approve",
        "--fingerprint",
        fingerprint,
      );
    const witnesses = (id: string) =>
      f.ledger
        .status(id)
        .events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED");
    const assertConfirmed = (id: string) =>
      expect(witnesses(id)).toEqual([expect.objectContaining({ actor: "human", session_id: parentSession })]);

    start(false);
    const oldIdentity = identity();
    expect(oldIdentity.code).toBe(0);
    openSpec(f, task);
    const fingerprint = pending(task);
    start(true);
    expect(identity().code).not.toBe(0);
    expect(prepare(task, oldIdentity.out, fingerprint).code).not.toBe(0);
    expect(bindings()).toEqual([]);
    expect(f.sends()).toEqual([]);
    expect(witnesses(task)).toEqual([]);

    // Loss of evidence during a refresh must preserve the prior approval exclusion.
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: null });
    hook({ hook_event_name: "SessionStart", source: "compact" });
    expect(registeredSource().process).toBeUndefined();
    expect(registeredSource().automation_only).toBe(true);
    f.env.REX_FIXTURE_ARGV = JSON.stringify({ [parentPid]: ["/fixture/codex", "--no-daemon"] });
    start(true);
    expect(identity().code).not.toBe(0);
    expect(bindings()).toEqual([]);

    const relay = f.register("--spawn", "--json");
    expect(relay.code).toBe(0);
    expect(relay.receipt.spawn.status).toBe("spawned");
    expect(f.creations()).toHaveLength(1);
    // The exact manual directive that the native panel would have issued stays valid.
    hook({ hook_event_name: "UserPromptSubmit", prompt: `确认规格 ${task}` });
    assertConfirmed(task);
    expect(bindings()).toEqual([]);

    // Live ancestry changing alone does not replace the registered evidence.
    processes(false);
    expect(identity().code).not.toBe(0);
    // A new verified legacy direct registration restores the native approval path.
    start(false);
    expect(registeredSource().automation_only).toBeUndefined();
    const current = identity();
    expect(current.code).toBe(0);
    const second = "fixture-native-spec";
    openSpec(f, second);
    const prepared = prepare(second, current.out, pending(second));
    expect(prepared.code).toBe(0);
    const submission = JSON.parse(prepared.out);
    expect(submission.status).toBe("prepared");
    expect(bindings()).toEqual([expect.objectContaining({ token: submission.token, state: "prepared" })]);
    expect(witnesses(second)).toEqual([]);
    hook({ hook_event_name: "UserPromptSubmit", prompt: submission.line });
    assertConfirmed(second);
    expect(bindings()).toEqual([expect.objectContaining({ token: submission.token, state: "completed" })]);
  } finally {
    base.cleanup();
  }
}, 90_000);
