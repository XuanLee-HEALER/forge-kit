import { expect, test } from "bun:test";
import { dlopen } from "bun:ffi";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inputHolders } from "../../src/verification-runtime/execution/verification-input-holders";
import {
  verificationLogDirectory,
  writerGone,
} from "../../src/verification-runtime/execution/verification-log";
import {
  verificationLsof,
  type LsofProbe,
  type LsofResult,
} from "../../src/verification-runtime/execution/verification-lsof";
import {
  resumeVerificationOwner,
  resumeVerificationSupervisor,
  verificationProcessIdentity,
  verificationProcessOwnsFile,
  verifyPausedVerificationOwner,
} from "../../src/verification-runtime/execution/verification-process-identity";

const result = (status: number | null, stdout = "", stderr = "", error?: Error): LsofResult => ({
  status,
  stdout,
  stderr,
  error,
  signal: null,
});
const failures = [
  undefined,
  result(null),
  result(0, "", "diagnostic"),
  result(1, "", "diagnostic"),
  result(1, "123\n"),
  result(1, "", "", new Error("execution error")),
  result(null, "123\n", "", Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
];

function temporary() {
  const dir = mkdtempSync(join(tmpdir(), "forge-lsof-"));
  const path = join(dir, "-fixture 'single' \"double\"");
  const other = path + "-other";
  writeFileSync(path, "fixture");
  writeFileSync(other, "fixture");
  return {
    dir,
    path,
    other,
    witness: { path, ...lstatSync(path) },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

async function holder(path: string, fd0 = true) {
  const fd = openSync(path, "r");
  let child: Bun.Subprocess<"ignore", "pipe", "pipe">;
  try {
    child = Bun.spawn([process.execPath, "-e", 'console.log("ready"); await Bun.sleep(30_000)'], {
      stdin: fd0 ? fd : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(fd0 ? {} : { extraFds: [fd] }),
    });
  } finally {
    closeSync(fd);
  }
  const cleanup = async () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
  };
  try {
    const reader = child.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    } finally {
      reader.releaseLock();
    }
    return { pid: child.pid, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function processSoftLimit() {
  // Darwin RLIMIT_NOFILE is 8; read the process limit without changing it.
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    getrlimit: { args: ["i32", "ptr"], returns: "i32" },
  });
  try {
    const limits = new BigUint64Array(2);
    expect(library.symbols.getrlimit(8, limits)).toBe(0);
    return Number(limits[0]);
  } finally {
    library.close();
  }
}

function softLimit() {
  const measure = spawnSync("/bin/sh", ["-c", "ulimit -S -n"], { encoding: "utf8" });
  expect(measure.status).toBe(0);
  return Number(measure.stdout.trim());
}

test("T01 real lsof uses literal argv, bounded latency and an isolated child soft limit", async () => {
  const f = temporary();
  let writer: Awaited<ReturnType<typeof holder>> | undefined;
  try {
    writer = await holder(f.path);
    const bunBefore = processSoftLimit();
    const before = softLimit();
    const executable = Bun.which("lsof", { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" });
    if (!executable) throw new Error("lsof unavailable");
    const scripts = new Set<string>();
    const timings: { status: number | null; ms: number }[] = [];
    for (let round = 0; round < 3; round++) {
      for (const [file, fd0, expected] of [
        [f.path, false, 0],
        [f.other, false, 1],
        [f.path, true, 0],
        [f.other, true, 1],
      ] as const) {
        const args = ["-nP", "-a", "-p", String(writer.pid), ...(fd0 ? ["-d", "0"] : []), "-t", "--", file];
        const run = ((command: string, argv: string[], options: { timeout: number }) => {
          expect(command).toBe("/bin/sh");
          expect(argv[0]).toBe("-c");
          scripts.add(argv[1]);
          expect(argv.slice(-args.length - 1)).toEqual([executable, ...args]);
          expect(options.timeout).toBe(1000);
          return spawnSync(command, argv, { ...options, encoding: "utf8" });
        }) as typeof spawnSync;
        const start = performance.now();
        const actual = verificationLsof(args, () => executable, run)!;
        const ms = performance.now() - start;
        timings.push({ status: actual.status, ms: Math.round(ms * 10) / 10 });
        expect(ms).toBeLessThan(1000);
        expect(actual.status).toBe(expected);
        expect(actual.stdout).toBe(expected === 0 ? String(writer.pid) + "\n" : "");
        expect(actual.stderr).toBe("");
        expect(actual.error).toBeUndefined();
      }
    }
    expect(scripts.size).toBe(1);
    const childMeasure = verificationLsof(["-c", "ulimit -S -n"], () => "/bin/sh")!;
    expect(childMeasure.status).toBe(0);
    const probeLimit = Number(childMeasure.stdout.trim());
    expect(probeLimit).toBeGreaterThan(0);
    expect(probeLimit).toBeLessThanOrEqual(before);
    if (before >= 1_048_576) expect(probeLimit).toBeLessThan(before);
    const after = softLimit();
    const bunAfter = processSoftLimit();
    expect(after).toBe(before);
    expect(bunAfter).toBe(bunBefore);
    console.log(
      JSON.stringify({
        lsofEvidence: {
          bunBefore,
          bunAfter,
          ordinaryInheritedBefore: before,
          ordinaryInheritedAfter: after,
          probeLimit,
          highLimit: bunBefore >= 1_048_576,
          timings,
        },
      }),
    );
  } finally {
    await writer?.cleanup();
    f.cleanup();
  }
}, 20_000);

test("T02 active log rotation requires positive evidence of no writer", async () => {
  const f = temporary();
  const dir = verificationLogDirectory(f.dir, 1);
  const active = (pid?: number, suffix = "active", expired = true) => {
    const path = join(dir, `verify-${randomUUID()}${pid ? "." + pid : ""}.${suffix}`);
    writeFileSync(path, "fixture contents");
    if (expired) utimesSync(path, new Date(0), new Date(0));
    return path;
  };
  const owned = active();
  const legacyOwned = active();
  const legacyFd = openSync(legacyOwned, "r");
  let writer: Awaited<ReturnType<typeof holder>> | undefined;
  try {
    writer = await holder(owned);
    const pidOwned = owned.replace(".active", `.${writer.pid}.active`);
    renameSync(owned, pidOwned);
    const oldStyle = active();
    const unused = active(writer.pid);
    const ordinary = active(undefined, "log");
    const fresh = active(undefined, "active", false);
    const unmanaged = active(undefined, "unknown");
    verificationLogDirectory(f.dir, 1);
    expect(readFileSync(pidOwned, "utf8")).toBe("fixture contents");
    for (const deleted of [oldStyle, unused, ordinary]) expect(existsSync(deleted)).toBe(false);
    for (const kept of [fresh, unmanaged, legacyOwned])
      expect(readFileSync(kept, "utf8")).toBe("fixture contents");
    await writer.cleanup();
    for (const failed of [...failures, result(0)]) {
      let calls = 0;
      expect(
        writerGone(pidOwned, String(writer.pid), () => {
          calls++;
          return failed;
        }),
      ).toBe(false);
      expect(calls).toBe(1);
      expect(readFileSync(pidOwned, "utf8")).toBe("fixture contents");
    }
    expect(writerGone(pidOwned, String(writer.pid), () => result(1))).toBe(true);
    verificationLogDirectory(f.dir, 1);
    expect(existsSync(pidOwned)).toBe(false);
  } finally {
    closeSync(legacyFd);
    await writer?.cleanup();
    f.cleanup();
  }
}, 10_000);

test("T03 ownership accepts only successful exact PID evidence", () => {
  const pid = 123;
  const exact = result(0, "123\n");
  expect(verificationProcessOwnsFile(pid, "fixture", () => exact)).toBe(true);
  for (const failed of [
    ...failures,
    result(0, "1234\n"),
    result(0, "9123\n"),
    result(0, "123junk\n"),
    result(0, "123\n456\n"),
    result(0, "123\n", "", new Error("failed")),
    result(1, "123\n"),
  ]) {
    expect(verificationProcessOwnsFile(pid, "fixture", () => failed)).toBe(false);
  }
});

async function stopped(pid: number, expected: boolean) {
  const until = Date.now() + 2000;
  while (Date.now() < until) {
    const ps = spawnSync("/bin/ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" });
    if (ps.status === 0 && ps.stdout.trim().startsWith("T") === expected) return;
    await Bun.sleep(15);
  }
  throw new Error("fixture did not reach requested stop state");
}

for (const resume of [resumeVerificationOwner, resumeVerificationSupervisor]) {
  test(`T03 ${resume.name} preserves identity and witness authorization`, async () => {
    const f = temporary();
    let cleanupWriter: (() => Promise<void>) | undefined;
    try {
      const writer = await holder(f.path);
      cleanupWriter = writer.cleanup;
      const identity = verificationProcessIdentity(writer.pid)!;
      expect(identity).toBeTruthy();
      process.kill(writer.pid, "SIGSTOP");
      await stopped(writer.pid, true);
      expect(() => verifyPausedVerificationOwner(writer.pid, identity, f.other)).toThrow(
        "Cannot verify ownership of paused verification process PID",
      );
      expect(() => verifyPausedVerificationOwner(writer.pid, "wrong identity", f.path)).toThrow(
        "Cannot verify ownership of paused verification process PID",
      );
      resume(writer.pid, identity, f.other);
      await stopped(writer.pid, true);
      resume(writer.pid, "wrong identity", f.path);
      await stopped(writer.pid, true);
      expect(() => verifyPausedVerificationOwner(writer.pid, identity, f.path)).not.toThrow();
      resume(writer.pid, identity, f.path);
      await stopped(writer.pid, false);
    } finally {
      await cleanupWriter?.();
      f.cleanup();
    }
  }, 10_000);
}

function pidsFrom(args: string[], path: string) {
  expect(args).toContain("-a");
  expect(args.slice(args.indexOf("-d"), args.indexOf("-d") + 2)).toEqual(["-d", "0"]);
  expect(args.slice(-2)).toEqual(["--", path]);
  expect(args).toContain("-p");
  const pids = args[args.indexOf("-p") + 1].split(",").map(Number);
  expect(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
  expect(pids.length).toBeGreaterThan(0);
  return pids;
}

test("T04 real candidate intersection excludes other descriptors, paths and omitted PIDs", async () => {
  const f = temporary();
  const writers: Awaited<ReturnType<typeof holder>>[] = [];
  try {
    for (const [path, fd0] of [
      [f.path, true],
      [f.path, false],
      [f.other, true],
      [f.path, true],
    ] as const)
      writers.push(await holder(path, fd0));
    let emptyCalls = 0;
    expect(
      inputHolders(f.witness, [], () => {
        emptyCalls++;
        return result(1);
      }),
    ).toEqual([]);
    expect(emptyCalls).toBe(0);
    const candidates = writers.slice(0, 3).map(({ pid }) => ({ pid }));
    const found = inputHolders(f.witness, candidates, (args) => {
      expect(pidsFrom(args, f.path)).toEqual(candidates.map(({ pid }) => pid));
      return verificationLsof(args);
    });
    expect(found).toEqual([candidates[0]]);
  } finally {
    await Promise.all(writers.map((writer) => writer.cleanup()));
    f.cleanup();
  }
}, 10_000);

test("T05 bounded batches merge exact, local evidence without duplicates and fail closed", () => {
  const f = temporary();
  try {
    const candidates = Array.from({ length: 513 }, (_, i) => ({ pid: 10_000 + i }));
    for (const order of [candidates, [...candidates].reverse()]) {
      const targets = [order[0].pid, order[256].pid, order[512].pid];
      const batches: number[][] = [];
      const probe: LsofProbe = (args) => {
        const ids = pidsFrom(args, f.path);
        batches.push(ids);
        const hits = targets.filter((pid) => ids.includes(pid));
        return result(
          0,
          [
            ...hits,
            ...hits,
            ...targets.filter((pid) => !ids.includes(pid)),
            99999,
            `0${ids[1]}`,
            `${ids[1]}bad`,
            `${ids[1]}.0`,
          ].join("\n") + "\n",
        );
      };
      expect(inputHolders(f.witness, order, probe).map(({ pid }) => pid)).toEqual(targets);
      expect(batches.length).toBeGreaterThan(1);
      expect(batches.flat()).toEqual(order.map(({ pid }) => pid));
      expect(batches.every((batch) => batch.length < candidates.length)).toBe(true);
      for (const failure of failures) expect(inputHolders(f.witness, order, () => failure)).toEqual([]);
      expect(
        inputHolders(f.witness, order, (args) =>
          result(0, `${pidsFrom(args, f.path)[0]}\n`, "", new Error("execution failed")),
        ),
      ).toEqual([]);
      expect(
        inputHolders(f.witness, order, (args) => ({
          ...result(0, `${pidsFrom(args, f.path)[0]}\n`),
          signal: "SIGTERM",
        })),
      ).toEqual([]);
    }
  } finally {
    f.cleanup();
  }
});

test("T05a mixed failed evidence requires successful confirmation and other batches survive", async () => {
  const f = temporary();
  const writers: Awaited<ReturnType<typeof holder>>[] = [];
  try {
    for (const path of [f.path, f.other, f.path, f.other]) writers.push(await holder(path));
    const [first, other, last, exited] = writers;
    await exited.cleanup();
    const candidates = [
      first,
      other,
      exited,
      ...Array.from({ length: 256 }, (_, i) => ({ pid: 100_000 + i })),
      last,
    ];
    const mixed = verificationLsof([
      "-nP",
      "-a",
      "-p",
      [first.pid, other.pid, exited.pid].join(","),
      "-d",
      "0",
      "-t",
      "--",
      f.path,
    ])!;
    expect(mixed.status).toBe(1);
    expect(mixed.stdout.trim()).toBe(String(first.pid));
    expect(mixed.stderr).toBe("");
    expect(inputHolders(f.witness, [first, other, exited]).map(({ pid }) => pid)).toEqual([first.pid]);
    for (const confirm of [false, true]) {
      const found = inputHolders(f.witness, candidates, (args) => {
        const ids = pidsFrom(args, f.path);
        if (ids.includes(exited.pid)) return mixed;
        if (ids.includes(first.pid)) return confirm ? result(0, `${first.pid}\n`) : undefined;
        if (ids.includes(last.pid)) return result(0, `${last.pid}\n`);
        return result(1);
      });
      expect(found.map(({ pid }) => pid)).toEqual(confirm ? [first.pid, last.pid] : [last.pid]);
    }
  } finally {
    await Promise.all(writers.map((writer) => writer.cleanup()));
    f.cleanup();
  }
}, 10_000);

test("T06 file identity is checked before and after each authorization query", () => {
  const f = temporary();
  try {
    const candidates = [{ pid: 123 }];
    const probe = () => result(0, "123\n");
    expect(inputHolders(f.witness, candidates, probe)).toEqual(candidates);
    expect(
      inputHolders(f.witness, candidates, () => {
        renameSync(f.other, f.path);
        return probe();
      }),
    ).toEqual([]);
    let staleCalls = 0;
    expect(
      inputHolders(f.witness, candidates, () => {
        staleCalls++;
        return probe();
      }),
    ).toEqual([]);
    expect(staleCalls).toBe(0);
    rmSync(f.path);
    expect(inputHolders(f.witness, candidates, probe)).toEqual([]);
  } finally {
    f.cleanup();
  }
});

test("T02/T03 public callers reject uncertain evidence in an isolated probe fixture", () => {
  const fixture = join(import.meta.dir, "verification-lsof-fixture.ts");
  const execution = Bun.spawnSync([process.execPath, "test", fixture], { timeout: 12_000 });
  const report = execution.stdout.toString() + execution.stderr.toString();
  expect(execution.exitCode, report).toBe(0);
  expect(report).toMatch(/\b1 pass/);
}, 15_000);

function stopFixtureGroup(pid: number | undefined) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

test("T04/T06 group cancellation scopes queries by UID and rechecks process identity before signals", async () => {
  const f = temporary();
  const writers: Awaited<ReturnType<typeof holder>>[] = [];
  let group: ReturnType<typeof spawn> | undefined;
  let exited: Promise<unknown> | undefined;
  try {
    for (let i = 0; i < 3; i++) writers.push(await holder(f.path));
    const [sameUid, otherUid, changingIdentity] = writers.map(({ pid }) => pid);
    const trace = join(f.dir, "trace");
    const source = join(import.meta.dir, "../../src/verification-runtime/execution/verification-group.ts");
    group = spawn(
      process.execPath,
      ["--preload", join(import.meta.dir, "verification-lsof-group-fixture.ts"), source],
      {
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        env: {
          ...process.env,
          FORGE_TEST_HOLDER_PIDS: JSON.stringify([sameUid, otherUid, changingIdentity]),
          FORGE_TEST_HOLDER_TRACE: trace,
        },
      },
    );
    exited = once(group, "exit");
    const message = once(group, "message");
    group.send({
      argv: [process.execPath, "-e", "await Bun.sleep(10_000)"],
      cwd: f.dir,
      env: process.env,
      inputPath: f.path,
    });
    const started = await Promise.race([message, Bun.sleep(2000).then(() => [])]);
    expect(started[0]).toEqual({ started: true });
    group.send({ cancel: true });
    const outcome = await Promise.race([exited, Bun.sleep(6000).then(() => null)]);
    expect(outcome).not.toBeNull();
    const rows = readFileSync(trace, "utf8")
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row) as { candidates?: number[]; pid?: number; signal?: string });
    const queries = rows.filter(({ candidates }) => candidates !== undefined);
    expect(queries.length).toBeGreaterThan(0);
    for (const query of queries) expect(query.candidates).toEqual([sameUid, changingIdentity]);
    const signals = rows.filter(({ pid }) => pid !== undefined);
    expect(signals.length).toBeGreaterThan(0);
    expect(signals.every(({ pid }) => pid === sameUid)).toBe(true);
    expect(signals.some(({ signal }) => signal === "SIGTERM")).toBe(true);
  } finally {
    if (group && group.exitCode === null && group.signalCode === null) stopFixtureGroup(group.pid);
    await exited;
    await Promise.all(writers.map((writer) => writer.cleanup()));
    f.cleanup();
  }
}, 12_000);
