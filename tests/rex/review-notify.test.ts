import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";
import { candidateCli, parentSession, parentFixture } from "../ledger/parent-fixture";

const permissionFrame = /\x1b\]7501;state=blocked:kind=permission:app=forge:msg=[^\x1b]*\x1b\\/g;
const statusFrame = /\x1b\]7501;[^\x1b]*\x1b\\/g;
const recoveryFrame = /^\x1b\]7501;state=(working|clear):app=forge\x1b\\$/;
const reason = "Fixture operator authorized another review round";

test("T09: Rex TTY follows actual review breaker receipts and successful recovery", () => {
  const f = parentFixture();
  const s = f.s;
  try {
    s.env.XDG_CONFIG_HOME = join(s.home, "config");
    s.env.XDG_DATA_HOME = join(s.home, "data");
    s.env.CODEX_HOME = join(s.home, ".codex");
    s.env.REX_BLOCK = "fixture-review-pane";
    const unavailableLog = join(s.root, "rex-unavailable");
    s.env.REX_UNAVAILABLE_LOG = unavailableLog;
    writeFileSync(join(s.bin, "rex"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$REX_UNAVAILABLE_LOG"\nexit 1\n', {
      mode: 0o755,
    });
    const repo = f.repo("app");
    const branch = "feature/review-fixture";
    repo.git("switch", "-c", branch);
    const head = repo.commit(branch, "fixture-change");
    const task = "review-fixture";
    f.open(parentSession, task);
    f.ledger(
      parentSession,
      "attach",
      task,
      "--repo",
      repo.name,
      "--branch",
      branch,
      "--base",
      repo.base,
      "--head",
      head,
    );
    f.freeze(parentSession, task);
    s.env.FORGE_SESSION_ID = parentSession;
    const jsonPath = join(s.root, "review-result.json");
    s.env.REVIEW_JSON = jsonPath;
    const report = s.privateFile(`.workbench/runs/${task}/review.md`, "Fixture review report.\n");
    let round = 0;
    const reviewArgs = (status: string, risk?: string) => [
      "review-record",
      task,
      "--repo",
      repo.name,
      "--branch",
      branch,
      "--base",
      repo.base,
      "--head",
      head,
      "--role",
      "quality",
      "--status",
      status,
      "--report",
      report,
      "--summary",
      "Fixture review result",
      "--session-id",
      reviewSession(`fixture-review-${round++}`),
      ...(risk ? ["--risk", risk] : []),
    ];
    const tty = (...args: string[]) => {
      writeFileSync(jsonPath, "");
      const result = s.run([
        "/usr/bin/script",
        "-q",
        "/dev/null",
        "/bin/sh",
        "-c",
        'exec "$@" > "$REVIEW_JSON"',
        "fixture",
        process.execPath,
        candidateCli,
        "ledger",
        ...args,
      ]);
      const output = result.out + result.err;
      return {
        code: result.code,
        output,
        stdout: readFileSync(jsonPath, "utf8"),
        frames: output.match(statusFrame) ?? [],
      };
    };
    const assertReview = (receipt: { seq: number }, status: string) => {
      const rows = f.ledger(parentSession, "reviews", task);
      expect(rows.find((row: { seq: number }) => row.seq === receipt.seq)).toMatchObject({
        status,
        role: "quality",
        repo: repo.name,
        branch,
        base: repo.base,
        head,
      });
      expect(f.ledger(parentSession, "waiver", "list", "--task", task)).toEqual([]);
      const readiness = f.call(parentSession, "readiness", task, "--json");
      expect(readiness.code).not.toBe(0);
      expect(JSON.parse(readiness.out)).toMatchObject({ ready: false });
    };
    const assertRecovery = (frames: string[]) => {
      expect(frames).toHaveLength(1);
      expect(frames[0]).toMatch(recoveryFrame);
    };
    const review = (status: string, risk?: string) => {
      const result = tty(...reviewArgs(status, risk));
      expect(result.code).toBe(0);
      const receipt = JSON.parse(result.stdout);
      if (receipt.circuit_breaker?.triggered === true) {
        expect(result.frames).toHaveLength(1);
        expect(result.output.match(permissionFrame) ?? []).toEqual(result.frames);
      } else if (status === "pass") assertRecovery(result.frames);
      else expect(result.frames).toEqual([]);
      assertReview(receipt, status);
      return receipt;
    };
    const reject = (diagnostic: RegExp, ...args: string[]) => {
      const before = snapshot(s.work);
      const result = tty(...args);
      expect(result.code).not.toBe(0);
      expect(result.output).toMatch(diagnostic);
      expect(result.stdout).toBe("");
      expect(result.frames).toEqual([]);
      expect(snapshot(s.work)).toEqual(before);
    };

    const resume = (...args: string[]) => ["review-resume", task, "--json", ...args];
    reject(/reason/i, ...resume());
    reject(/effective blocked/i, ...resume("--reason", reason));
    reject(/repository and branch/i, ...resume("--reason", reason, "--branch", "missing"));
    reject(/status/i, ...reviewArgs("invalid"));
    expect(review("blocked", "L3").circuit_breaker?.triggered).not.toBe(true);
    expect(review("blocked", "L3").circuit_breaker).toMatchObject({
      triggered: true,
      consecutive_blocked: 2,
      latest_risk: "L3",
    });
    review("pass");
    reject(/effective blocked/i, ...resume("--reason", reason));

    for (let i = 0; i < 2; i++) expect(review("blocked", "L1").circuit_breaker?.triggered).not.toBe(true);
    const breaker = review("blocked", "L1");
    expect(breaker.circuit_breaker).toMatchObject({
      triggered: true,
      consecutive_blocked: 3,
      reason: "convergence_stalled",
    });
    reject(/nonempty.*reason/i, ...resume("--reason", ""));
    reject(/nonempty.*reason/i, ...resume("--reason", "  "));
    const resumed = tty(...resume("--reason", reason));
    expect(resumed.code).toBe(0);
    assertRecovery(resumed.frames);
    const event = JSON.parse(resumed.stdout);
    expect(event).toMatchObject({ event_type: "REVIEW_BREAKER_RESUMED", repo: repo.name, branch });
    expect(JSON.parse(event.payload_json)).toMatchObject({
      reason,
      resumed_after_seq: breaker.seq,
      previous_consecutive_blocked: 3,
    });
    expect(f.status(task).events.find((row: { seq: number }) => row.seq === event.seq)).toEqual(event);
    expect(review("blocked", "L1").circuit_breaker?.triggered).not.toBe(true);

    // With no TTY, a synthetic Rex failure must leave a successful review receipt intact.
    writeFileSync(unavailableLog, "");
    const nonTTY = s.privateFile(
      "notification-pipe.ts",
      'Object.defineProperty(process.stderr, "isTTY", { configurable: true, value: false });\n',
    );
    const unavailable = s.run([
      "/bin/sh",
      "-c",
      'exec "$@" 2> "$REVIEW_JSON"',
      "fixture",
      process.execPath,
      "--preload",
      nonTTY,
      candidateCli,
      "ledger",
      ...reviewArgs("pass"),
    ]);
    expect(unavailable.code).toBe(0);
    expect(unavailable.err + readFileSync(jsonPath, "utf8")).not.toMatch(statusFrame);
    expect(readFileSync(unavailableLog, "utf8")).toContain("whoami");
    assertReview(JSON.parse(unavailable.out), "pass");
    f.ledger(parentSession, "cancel", task, "--reason", "Fixture complete");
    reject(/OPEN task/i, ...resume("--reason", reason));
  } finally {
    s.cleanup();
  }
}, 90_000);

test("T09: CLI help and Rex chapter explain shared daemon per-pane isolation", () => {
  const f = parentFixture();
  try {
    const texts = [
      ["ask", "--help"],
      ["rex", "status", "--help"],
    ].map((args) => {
      const result = f.invoke(candidateCli, parentSession, args);
      expect(result.code).toBe(0);
      return result.out;
    });
    for (const text of texts) expect(text).toContain("Codex 0.180+");
    texts.push(readFileSync(join(import.meta.dir, "../../docs/src/03-control-plane/rex.md"), "utf8"));
    for (const text of texts) {
      expect(text).toContain("app-server-daemon");
      expect(text).toMatch(/may ignore pane-specific variables|可能忽略(?:个别)?窗格的环境变量/);
      expect(text).toContain("FORGE_REX_ASK=off codex --no-daemon");
    }
  } finally {
    f.s.cleanup();
  }
});
