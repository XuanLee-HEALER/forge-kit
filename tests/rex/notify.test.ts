import { expect, test } from "bun:test";
import { constants, writeFileSync } from "node:fs";
import { join } from "node:path";
import { rexFixture, type RexFixture } from "./fixture";

type Scenario = {
  direct?: boolean;
  observation?: string;
  failure?: string;
  path?: string;
  guard?: boolean;
  boundary?: { node: number; path?: string; argv?: string[] | null };
  snapshot?: "before" | "after";
  noTTY?: "?" | "??";
  ordinaryArgv?: string[];
  proofs?: boolean;
};

function notifyPs(f: RexFixture) {
  const table = join(f.root, "ps-table");
  const phase = join(f.root, "ps-phase");
  writeFileSync(
    join(f.bin, "ps"),
    `#!/bin/sh
if [ "$*" = "-ww -axo uid=,pid=,ppid=,pgid=,tpgid=,tty=,stat=,lstart=,comm=" ]; then
  if [ "$(cat "${phase}")" = before ]; then echo after > "${phase}"; else echo before > "${phase}"; fi
  cat "${table}-$(cat "${phase}")"
  exit 0
fi
[ "$#" = 19 ] && [ "$1 $2" = "-ww -p" ] || exit 1
awk -v pid="$3" '$2 == pid { sub(/^[^ ]+ /, ""); print; found=1 } END { if (!found) exit 1 }' "${table}-$(cat "${phase}")"
`,
    { mode: 0o755 },
  );
}

function fixture() {
  const f = rexFixture();
  f.privateFile(".workbench/workbench.yaml", "name: Fixture Desk\nrepos: []\nledger:\n  enabled: true\n");
  f.env.REX_BLOCK = "fixture-block";
  f.env.REX_SESSION = "fixture-session";
  f.env.REX_SERVER = "local";
  notifyPs(f);
  f.setMock(`
    const args2 = args.filter(a => a !== "--autostart=false");
    const observation = JSON.parse(process.env.NOTIFY_SCENARIO).observation;
    if (observation === "timeout") { Bun.sleepSync(5000); process.exit(1); }
    if (observation === "error") { console.error("fixture query diagnostic"); process.exit(1); }
    const [command,verb] = args2;
    if (command === "whoami") {
      console.log(JSON.stringify({principal:{kind:"peer",transport:"unix",uid:process.getuid()},block_id:"fixture-block",session_id:"fixture-session"}));
    } else if (command === "block" && verb === "list") {
      console.log(JSON.stringify({blocks:[{block_id:"fixture-block"},{block_id:"other-block"}]}));
    } else if (command === "block" && verb === "inspect") {
      console.log(JSON.stringify({session_id:observation === "other-session" ? "unrelated-session":"fixture-session",block:{block_id:observation === "other-block"?"unrelated-block":args2[args2.indexOf("-s")+2]}}));
    } else if (command === "block" && verb === "call" && args2.includes("process")) {
      if (observation === "missing") process.exit(1);
      if (observation === "malformed") console.log("{");
      else if (observation === "bad-pid") {
        const data = JSON.parse(process.env.NOTIFY_PROCESS);
        data.foreground.pid = "invalid";
        console.log(JSON.stringify(data));
      } else console.log(observation === "unrelated" || args2.includes("other-block") ? process.env.NOTIFY_UNRELATED : process.env.NOTIFY_PROCESS);
    } else process.exit(1);
  `);
  return f;
}

function probe(f: RexFixture, scenario: Scenario) {
  f.env.NOTIFY_SCENARIO = JSON.stringify(scenario);
  f.clearCalls();
  const started = performance.now();
  const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "notify-probe.ts")], {
    cwd: f.work,
    env: f.env,
    timeout: 6000,
    stdin: scenario.guard
      ? Buffer.from(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: f.work,
            tool_name: "Bash",
            tool_input: { command: "git push --force origin main" },
          }),
        )
      : undefined,
  });
  const elapsed = performance.now() - started;
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  expect(result.stderr.toString()).toBe("");
  const output = result.stdout.toString();
  expect(output).not.toContain("\x1b]7501;");
  expect(output).not.toContain("fixture-only-secret");
  const records = output
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const parsed = records.pop() as {
    calls: unknown[][];
    frames: string[];
    proofs?: { before: boolean; after: boolean; target: string | null };
  };
  return { ...parsed, elapsed, queries: f.calls(), guardResult: records };
}

function withFixture(run: (f: RexFixture) => void) {
  const f = fixture();
  try {
    run(f);
  } finally {
    f.cleanup();
  }
}

test("T06 direct tty preserves fd 2 and CI/non-Rex/remote contexts do not write to devices", () =>
  withFixture((f) => {
    const direct = probe(f, { direct: true });
    expect(direct.calls).toEqual(Array.from({ length: 6 }, () => ["write", 2]));
    expect(direct.queries).toEqual([]);
    f.env.CI = "1";
    expect(probe(f, {}).calls).toEqual([]);
    delete f.env.CI;
    f.env.REX_SERVER = "tcp://remote.invalid:1999";
    expect(probe(f, {}).calls).toEqual([]);
    f.env.REX_SERVER = "local";
    delete f.env.REX_BLOCK;
    delete f.env.REX_SESSION;
    expect(probe(f, {}).calls).toEqual([]);
    f.env.REX_BLOCK = "fixture-block";
    f.env.REX_SESSION = "fixture-session";
    expect(probe(f, { observation: "unknown" }).calls).toEqual([]);
  }));

test("T07 non-TTY notification writes only to the uniquely owned process terminal", () =>
  withFixture((f) => {
    const result = probe(f, { failure: "unused" });
    const flags = constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK;
    expect(result.calls).toEqual([
      ["lstat", "/dev/ttys998"],
      ["open", "/dev/ttys998", flags],
      ["fstat", 910],
      ["write", 910],
      ["close", 910],
    ]);
    expect(result.frames).toHaveLength(1);
    expect(result.frames[0]).toMatch(/^\x1b\]7501;state=blocked:kind=permission:app=forge:msg=/);
    expect(
      result.queries.some(
        (args) =>
          args.includes("process") && args.includes("fixture-block") && args.includes("fixture-session"),
      ),
    ).toBe(true);
    expect(probe(f, { observation: "root-login", failure: "unused" }).frames).toEqual(result.frames);
    // Without a block selector, a directly proven ancestor tree can still own the terminal.
    delete f.env.REX_BLOCK;
    f.env.TERM_PROGRAM = "rex";
    expect(probe(f, { failure: "unused" }).frames).toEqual(result.frames);
  }));

test(
  "T08 uncertain observations abandon notification and next valid observation recovers",
  () =>
    withFixture((f) => {
      for (const observation of [
        "missing",
        "malformed",
        "bad-pid",
        "other-session",
        "other-block",
        "unrelated",
        "conflict",
        "unknown",
        "bad-tty",
        "error",
        "timeout",
        "root-child-mismatch",
        "root-login-fake-path",
        "root-login-fake-command",
        "root-foreground",
      ]) {
        const result = probe(f, { observation, failure: "unused" });
        expect(result.calls, observation).toEqual([]);
        expect(result.frames).toEqual([]);
        expect(result.elapsed, observation).toBeLessThan(4000);
        expect(
          result.queries.every((args) => !args.some((arg) => ["do", "focus", "write", "send"].includes(arg))),
        ).toBe(true);
      }
      writeFileSync(join(f.bin, "ps"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      expect(probe(f, { failure: "unused" }).calls).toEqual([]);
      writeFileSync(join(f.bin, "ps"), "#!/bin/sh\nexec /bin/sleep 5\n", { mode: 0o755 });
      const psTimeout = probe(f, { failure: "unused" });
      expect(psTimeout.calls).toEqual([]);
      expect(psTimeout.elapsed).toBeLessThan(4000);
      notifyPs(f);
      expect(probe(f, { failure: "unused" }).frames).toHaveLength(1);
    }),
  30_000,
);

test("T09 device rejects unsafe paths, symlinks, wrong owners, and replacements", () =>
  withFixture((f) => {
    for (const path of [
      "ttys998",
      "/dev/tty",
      "/dev/null",
      "/dev/ttys998x",
      "/dev/../dev/ttys998",
      "/dev/ttys998\n",
    ]) {
      expect(probe(f, { path }).calls, path).toEqual([]);
    }
    for (const failure of [
      "symlink",
      "lstat-file",
      "lstat-uid",
      "open-error",
      "replaced",
      "fstat-file",
      "fstat-uid",
    ]) {
      const result = probe(f, { failure });
      expect(result.frames, failure).toEqual([]);
      expect(result.calls.filter((call) => call[0] === "write")).toEqual([]);
      expect(result.calls.map((call) => call[0])).toEqual(
        ["symlink", "lstat-file", "lstat-uid"].includes(failure)
          ? ["lstat"]
          : failure === "open-error"
            ? ["lstat", "open"]
            : ["lstat", "open", "fstat", "close"],
      );
    }
    expect(probe(f, { path: "/dev/ttys998" }).frames).toEqual(["fixture frame"]);
  }));

test(
  "T10 notification I/O errors and partial writes stay local, do not retry, and close opened FD",
  () =>
    withFixture((f) => {
      f.env.CI = "1";
      const baseline = probe(f, { guard: true });
      expect(baseline.guardResult).toMatchObject([{ hookSpecificOutput: { permissionDecision: "deny" } }]);
      expect(baseline.calls).toEqual([]);
      delete f.env.CI;
      for (const failure of [
        "lstat-error",
        "open-error",
        "fstat-error",
        "write-error",
        "zero",
        "short",
        "eagain",
        "close-error",
      ]) {
        const guard = probe(f, { failure, guard: true });
        expect(guard.guardResult).toEqual(baseline.guardResult);
        expect(guard.calls).toEqual([]);
        expect(guard.frames).toEqual([]);
        expect(guard.elapsed).toBeLessThan(4000);
        const result = probe(f, { failure });
        expect(result.calls.map((call) => call[0])).toEqual(
          failure === "lstat-error"
            ? ["lstat"]
            : failure === "open-error"
              ? ["lstat", "open"]
              : failure === "fstat-error"
                ? ["lstat", "open", "fstat", "close"]
                : ["lstat", "open", "fstat", "write", "close"],
        );
        expect(result.elapsed).toBeLessThan(4000);
      }
      const recovered = probe(f, { guard: true });
      expect(recovered.guardResult).toEqual(baseline.guardResult);
      expect(recovered.calls).toEqual([]);
      expect(recovered.frames).toEqual([]);
      expect(probe(f, { failure: "unused" }).frames).toHaveLength(1);
    }),
  30_000,
);

test("T11 direct and fallback OSC frames match exactly and retain sanitized fields", () =>
  withFixture((f) => {
    const direct = probe(f, { direct: true });
    const piped = probe(f, {});
    expect(piped.frames).toEqual(direct.frames);
    const permission = Buffer.from("Forge requires operator attention").toString("base64");
    const question = Buffer.from("Forge is waiting for an answer").toString("base64");
    expect(piped.frames.slice(0, 5)).toEqual([
      `\x1b]7501;state=blocked:kind=permission:app=forge:msg=${permission}\x1b\\`,
      `\x1b]7501;state=blocked:kind=permission:app=forge:msg=${permission}\x1b\\`,
      `\x1b]7501;state=blocked:kind=question:app=forge:msg=${question}\x1b\\`,
      "\x1b]7501;state=working:app=forge\x1b\\",
      "\x1b]7501;state=clear:app=forge\x1b\\",
    ]);
    const frame = piped.frames[5];
    const match = /^\x1b\]7501;state=blocked:kind=question:app=forge:msg=([A-Za-z0-9+/=]+)\x1b\\$/.exec(
      frame,
    );
    expect(match).not.toBeNull();
    const decoded = Buffer.from(match![1], "base64").toString();
    expect(decoded).toContain("token=***");
    expect(decoded).not.toContain("fixture-only-secret");
    expect(decoded).not.toMatch(/[\x00-\x1f\x7f-\x9f]/);
    expect(decoded).toHaveLength(256);
  }));

const permissionFrame = `\x1b]7501;state=blocked:kind=permission:app=forge:msg=${Buffer.from("Forge requires operator attention").toString("base64")}\x1b\\`;

function successfulPermission(result: ReturnType<typeof probe>) {
  const flags = constants.O_NOFOLLOW | constants.O_WRONLY | constants.O_NOCTTY | constants.O_NONBLOCK;
  expect(result.proofs).toEqual({ before: true, after: true, target: "/dev/ttys998" });
  expect(result.calls).toEqual([
    ["lstat", "/dev/ttys998"],
    ["open", "/dev/ttys998", flags],
    ["fstat", 910],
    ["write", 910],
    ["close", 910],
  ]);
  expect(result.frames).toEqual([permissionFrame]);
}

function rejectedPermission(result: ReturnType<typeof probe>, before = false, after = false) {
  expect(result.proofs).toEqual({ before, after, target: null });
  expect(result.calls).toEqual([]);
  expect(result.frames).toEqual([]);
  expect(Buffer.byteLength(result.frames.join(""))).toBe(0);
  expect(
    result.queries.every((args) => !args.some((arg) => ["do", "focus", "write", "send"].includes(arg))),
  ).toBe(true);
}

test(
  "daemon isolation T01: boundaries anywhere in a proven ancestor chain prevent terminal writes",
  () =>
    withFixture((f) => {
      const base: Scenario = { failure: "unused", noTTY: "??", proofs: true };
      successfulPermission(probe(f, base));
      for (const node of [0, 1, 2, 3]) {
        const path = `/fixture/app-server-daemon/${node === 2 ? "codex" : "helper"}`;
        rejectedPermission(probe(f, { ...base, boundary: { node, path } }));
      }
      for (const args of [["app-server"], ["app-server", "--listen", "stdio://"], ["--managed-daemon"]]) {
        rejectedPermission(probe(f, { ...base, boundary: { node: 2, argv: ["/fixture/codex", ...args] } }));
      }
    }),
  30_000,
);

test(
  "daemon isolation T02: a daemon in either snapshot prevents terminal writes",
  () =>
    withFixture((f) => {
      const base: Scenario = { failure: "unused", noTTY: "??", proofs: true };
      const boundary = { node: 2, argv: ["/fixture/codex", "app-server", "--listen", "stdio://"] };
      // Only argv changes, while both ps snapshots retain exactly the same process identity.
      rejectedPermission(probe(f, { ...base, boundary, snapshot: "before" }), false, true);
      rejectedPermission(probe(f, { ...base, boundary, snapshot: "after" }), true, false);
      for (const argv of [null, ["/fixture/other/codex"], ["/fixture/codex", "--unknown-option"]]) {
        rejectedPermission(probe(f, { ...base, boundary: { node: 2, argv } }));
      }
      successfulPermission(probe(f, base));
    }),
  30_000,
);

test(
  "daemon isolation T03: direct hook ancestry and ordinary prompt text preserve one exact permission frame",
  () =>
    withFixture((f) => {
      for (const noTTY of ["??", "?"] as const) {
        successfulPermission(probe(f, { failure: "unused", noTTY, proofs: true }));
      }
      for (const text of ["app-server-daemon", "app-server", "--managed-daemon"]) {
        successfulPermission(
          probe(f, { failure: "unused", noTTY: "??", proofs: true, ordinaryArgv: ["ordinary prompt", text] }),
        );
      }
    }),
  30_000,
);
