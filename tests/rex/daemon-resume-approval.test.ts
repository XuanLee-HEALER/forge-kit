import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mainSession, openSpec } from "./approval-fixture";
import { terminal } from "./runtime-fixture";
import { type Candidate, candidate, discoveryFixture } from "./session-discovery-fixture";

test("Rex daemon resume restores native panel eligibility only after a verified replacement identity", async () => {
  const f = discoveryFixture();
  try {
    f.env.FORGE_SESSION_ID = mainSession;
    const old = candidate(1);
    const replacement = candidate(2);
    const previous = { ...f.record(mainSession, old), automation_only: true as const };
    const path = join(f.env.XDG_DATA_HOME, "forge-kit", "approval-bindings.json");
    const observations = (target: Candidate) => ({
      process: terminal(f, target.identity.pid),
      pwd: { cwd: f.rootDir },
      input_mode: { mode: "terminal" },
      rex_session_id: target.selector,
      origin: "palette",
    });
    const panel = (target: Candidate) => {
      const observed = observations(target);
      const replies = [
        [
          ["-s", target.selector, "block", "list", "--json"],
          { blocks: [{ block_id: target.block, window_id: target.window }] },
        ],
        ...(["process", "pwd", "input_mode"] as const).map((method) => [
          ["block", "call", "-s", target.selector, "-b", target.block, method],
          observed[method],
        ]),
      ];
      f.setMock(`
        const reply = ${JSON.stringify(replies)}.find(([argv]) => JSON.stringify(argv) === JSON.stringify(args));
        if (!reply) process.exit(1);
        console.log(JSON.stringify(reply[1]));
      `);
      return f.call("rex", "identity", "--block", target.block, "--observations", JSON.stringify(observed));
    };

    // The prior restricted registration is a synthetic fixture. A live observation
    // alone must never grant the restricted record the original approval eligibility.
    f.seed([previous]);
    f.processes([old]);
    expect(panel(old).code).not.toBe(0);
    f.roster([f.observe(old)]);
    const sameProcess = await f.start(mainSession, "resume");
    expect(sameProcess.process).toEqual(old.identity);
    expect(sameProcess.automation_only).toBe(true);
    expect(panel(old).code).not.toBe(0);

    f.seed([previous]);
    f.processes([replacement]);
    f.roster([f.observe(replacement)], { value: {} });
    const incomplete = await f.start(mainSession, "resume");
    expect(incomplete.process).toBeUndefined();
    expect(incomplete.automation_only).toBe(true);
    expect(panel(replacement).code).not.toBe(0);

    // A subsequent discovery with no recorded prior process cannot prove replacement.
    f.roster([f.observe(replacement)]);
    const missing = await f.start(mainSession, "resume");
    expect(missing.automation_only).toBe(true);
    expect(panel(replacement).code).not.toBe(0);
    expect(existsSync(path)).toBe(false);

    // Enumeration alone is insufficient when the chosen foreground changes
    // during the final target confirmation under the registry lock.
    f.seed([previous]);
    f.roster([
      f.observe(replacement, f.rootDir, {
        reply: {
          script: `console.log(JSON.stringify(count === 1 ? ${JSON.stringify(observations(replacement).process)} : {foreground: null}));`,
        },
      }),
    ]);
    const drifted = await f.start(mainSession, "resume");
    expect(f.calls().filter((args) => args.at(-1) === "process")).toHaveLength(2);
    expect(drifted.process).toBeUndefined();
    expect(drifted.automation_only).toBe(true);
    expect(panel(replacement).code).not.toBe(0);

    f.seed([previous]);
    f.roster([f.observe(replacement)]);
    const compact = await f.start(mainSession, "compact");
    expect(compact.process).toEqual(replacement.identity);
    expect(compact.automation_only).toBe(true);
    expect(panel(replacement).code).not.toBe(0);

    // In the normal resume path, the old process has exited and a different root
    // Codex process occupies the independently enumerated terminal.
    f.seed([previous]);
    f.roster([f.observe(replacement)]);
    const resumed = await f.start(mainSession, "resume");
    f.assertTarget(resumed, replacement);
    expect(resumed).toMatchObject({ name: previous.name, started_at: previous.started_at });
    const identity = panel(replacement);
    expect(identity.code, identity.err).toBe(0);
    expect(JSON.parse(identity.out)).toMatchObject({
      session_id: mainSession,
      block_id: replacement.block,
      process: replacement.identity,
    });

    const task = "fixture-daemon-resume";
    openSpec(f, task);
    const pending = JSON.parse(f.ok("rex", "pending", "--json", "--session", mainSession));
    const item = pending.pending.find((entry: { id: string }) => entry.id === task);
    expect(item).toBeDefined();
    const prepared = f.call(
      "rex",
      "prepare-submit",
      "--identity",
      identity.out,
      "--observations",
      JSON.stringify(observations(replacement)),
      "--kind",
      "spec",
      "--id",
      task,
      "--action",
      "approve",
      "--fingerprint",
      item.fingerprint,
    );
    expect(prepared.code, prepared.err).toBe(0);
    const receipt = JSON.parse(prepared.out);
    expect(receipt.status).toBe("prepared");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual([
      expect.objectContaining({ token: receipt.token, state: "prepared" }),
    ]);
    const status = JSON.parse(f.ok("ledger", "status", "--task", task, "--json"));
    expect(
      status.events.filter((event: { event_type: string }) => event.event_type === "SPEC_CONFIRMED"),
    ).toEqual([]);
    expect(f.calls().some((args) => args.some((arg) => ["send", "write", "do"].includes(arg)))).toBe(false);
  } finally {
    f.cleanup();
  }
}, 90_000);
