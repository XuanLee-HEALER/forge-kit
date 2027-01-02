import { expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { resolveInstance } from "../../src/workbench/instance";
import { bootstrap, kit, sandbox } from "../helpers/sandbox";
import { verificationEntry, verificationModes, type VerificationMode } from "../helpers/verification-cli";
import { runnerScripts } from "./test-suite-fixture";

const timeout = 15_000;
const processTestTimeout = 45_000;
const queued = /queue|waiting|排队|等待/i;
const entry = verificationEntry();

async function waitFor<T>(label: string, observe: () => T | false, limit = timeout): Promise<T> {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    const observed = observe();
    if (observed !== false) return observed;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for " + label);
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
  const status = Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(pid)]);
  const state = status.stdout.toString().trim();
  return state !== "" && !state.startsWith("Z");
}

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? filesUnder(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

type Checkout = { id: string; repo: string; dir: string; branch: string; base: string; head: string };
type ProcessMarker = {
  role: "stage" | "child" | "grandchild" | "suite" | "git" | "git-child" | "git-grandchild" | "writer";
  sha: string;
  pid: number;
};
type Evidence = { kind: string; status: string; sha: string; repo: string; seq: number; meta?: unknown };
type Lease = {
  pid: number;
  sha: string;
  mode: string;
  started_at: string;
  token: string;
  supervisor_pid?: number;
};

function fixture(mode?: VerificationMode) {
  const s = sandbox();
  try {
    s.fresh();
    // The copied runner resolves Commander from the common ancestor of the test worktrees.
    symlinkSync(join(kit, "node_modules"), join(s.root, "node_modules"));
  } catch (error) {
    s.cleanup();
    throw error;
  }
  const verification = mode && entry(mode, s.root);
  const verifyCommand = verification ? verification.argv : [bootstrap];
  s.env.FORGE_WORKBENCH_ROOT = realpathSync(s.work);
  const configFile = join(s.work, ".workbench/workbench.yaml");
  const config = parse(readFileSync(configFile, "utf8"));
  const trace = join(s.root, "processes.jsonl");
  const started = new Set<Bun.Subprocess>();
  const runs = join(s.work, ".workbench/runs");
  let launchCount = 0;
  const gate = (sha: string) => join(s.root, sha + ".release");
  const signalSeen = (sha: string) => join(s.root, sha + ".term");
  const holding = (sha: string) => join(s.root, sha + ".hold");
  const fail = (sha: string) => join(s.root, sha + ".fail");
  const probe = `
    import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
    import { spawn } from "node:child_process";
    const trace = ${JSON.stringify(trace)};
    const directory = ${JSON.stringify(s.root)};
    const sha = Bun.spawnSync(["git","rev-parse","HEAD"]).stdout.toString().trim();
    const role = process.env.PROBE_ROLE ?? "stage";
    if (role === "stage" && process.env.FORGE_FIXTURE_INPUT) {
      if (readFileSync(process.env.FORGE_FIXTURE_INPUT, "utf8") !== "fixture content")
        throw new Error("Incorrect verification fixture contents");
      writeFileSync(directory + "/" + sha + ".fixture-read", "fixture content");
    }
    if (role === "writer") {
      process.on("SIGTERM", () => {});
      console.log("Detached writer retained its output pipe");
      appendFileSync(trace, JSON.stringify({ role, sha, pid: process.pid }) + "\\n");
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && !existsSync(directory + "/" + sha + ".writer-release")) await Bun.sleep(30);
      process.exit(0);
    }
    if (role === "stage" && existsSync(directory + "/" + sha + ".writer")) {
      spawn(process.execPath, ["-e", process.env.PROBE_PROGRAM], {
        env: { ...process.env, PROBE_ROLE: "writer" },
        detached: true,
        stdio: "inherit",
      }).unref();
      appendFileSync(trace, JSON.stringify({ role, sha, pid: process.pid }) + "\\n");
      while (!existsSync(directory + "/" + sha + ".release")) await Bun.sleep(30);
      process.exit(0);
    }
    const hold = existsSync(directory + "/" + sha + ".hold");
    if (hold) process.on("SIGTERM", () => writeFileSync(directory + "/" + sha + ".term", ""));
    const next = role === "stage" ? "child" : role === "child" ? "grandchild" : "";
    const descendant = next && spawn(process.execPath, ["-e", process.env.PROBE_PROGRAM], {
      env: { ...process.env, PROBE_ROLE: next },
      stdio: "inherit",
    });
    const exited = descendant && new Promise(resolve => descendant.once("exit", resolve));
    appendFileSync(trace, JSON.stringify({ role, sha, pid: process.pid }) + "\\n");
    while (!existsSync(directory + "/" + sha + ".release")) await Bun.sleep(30);
    if (exited) await exited;
    if (existsSync(directory + "/" + sha + ".fail")) {
      console.error("Fixture stage failed intentionally");
      process.exitCode = 3;
    }
  `;
  const probeArg = `process.env.PROBE_PROGRAM = ${JSON.stringify(probe)};
${probe}`;
  function blockIsolatedCheckout(sha: string) {
    const git = Bun.which("git", { PATH: s.env.PATH });
    if (!git) throw new Error("Git is required for the isolated checkout fixture");
    const blocker = join(s.root, "block-git.ts");
    writeFileSync(
      blocker,
      `import { appendFileSync } from "node:fs";
       import { spawn } from "node:child_process";
       const depth = Number(process.argv[2] ?? 0);
       const role = ["git", "git-child", "git-grandchild"][depth];
       process.on("SIGTERM", () => {});
       if (depth < 2) spawn(process.execPath, [import.meta.path, String(depth + 1)], { stdio: "inherit" });
       appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ role, sha: ${JSON.stringify(sha)}, pid: process.pid }) + "\\n");
       await Bun.sleep(30_000);`,
    );
    // Keep the executable static and bind each sandbox via data beside its shim symlink.
    // Isolated verification filters environment variables, but preserves the fixture PATH.
    writeFileSync(join(s.bin, "checkout-git-shim.data"), `${sha}\n${git}\n`, { mode: 0o600 });
    symlinkSync(join(kit, "tests/fixtures/checkout-git-shim.sh"), join(s.bin, "git"));
  }
  const git = (cwd: string, ...args: string[]) => s.git(cwd, ...args).trim();
  const call = (...args: string[]) => s.run([bootstrap, ...args]);
  const ledger = (...args: string[]) => JSON.parse(s.ok([bootstrap, "ledger", ...args]));
  const repos = new Set<string>(["."]);
  function configure(max?: unknown, suite = false, stageTimeout = 30_000) {
    const argv = suite ? ["bun", "run", "test:all"] : ["bun", "-e", probeArg];
    const inputs = suite
      ? ["package.json", ...runnerScripts, "tests/helpers/git-tool.ts", "tests/probe.test.ts"]
      : [];
    writeFileSync(
      configFile,
      stringify({
        ...config,
        repos: [...repos],
        extensions: {
          actions: { probe: { purpose: "verify", cwd: ".", argv, inputs } },
          stages: { probe: { action: "probe" } },
          verification: {
            stages: ["probe"],
            timeout_ms: stageTimeout,
            ...(max === undefined ? {} : { max_concurrent: max }),
          },
        },
      }),
    );
  }
  function repo(name: string, suite = false) {
    repos.add(name);
    const dir = join(s.work, name);
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-b", "main");
    git(dir, "config", "user.name", "Verification fixture");
    git(dir, "config", "user.email", "fixture@example.invalid");
    writeFileSync(join(dir, "revision.txt"), "base");
    git(dir, "add", "--", "revision.txt");
    if (suite) {
      mkdirSync(join(dir, "scripts"));
      mkdirSync(join(dir, "tests/helpers"), { recursive: true });
      for (const path of runnerScripts) copyFileSync(join(kit, path), join(dir, path));
      copyFileSync(join(kit, "tests/helpers/git-tool.ts"), join(dir, "tests/helpers/git-tool.ts"));
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ scripts: { "test:all": "bun scripts/test-all.ts" } }),
      );
      writeFileSync(
        join(dir, "tests/probe.test.ts"),
        `import { test } from "bun:test";
         import { appendFileSync, existsSync } from "node:fs";
         test("stage gate", async () => {
           const sha = Bun.spawnSync(["git","rev-parse","HEAD"]).stdout.toString().trim();
           appendFileSync(${JSON.stringify(trace)}, JSON.stringify({ role: "suite", sha, pid: process.pid }) + "\\n");
           while (!existsSync(${JSON.stringify(s.root)} + "/" + sha + ".release")) await Bun.sleep(30);
         }, 30_000);`,
      );
      git(
        dir,
        "add",
        "--",
        "package.json",
        ...runnerScripts,
        "tests/helpers/git-tool.ts",
        "tests/probe.test.ts",
      );
    }
    git(dir, "commit", "-m", "base");
    return dir;
  }
  function advance(checkout: Checkout, revision: string) {
    writeFileSync(join(checkout.dir, "revision.txt"), revision);
    git(checkout.dir, "add", "--", "revision.txt");
    git(checkout.dir, "commit", "-m", revision);
    return { ...checkout, head: git(checkout.dir, "rev-parse", "HEAD") };
  }
  function checkout(id: string, name = ".", attach = false): Checkout {
    const source = join(s.work, name);
    const base = git(source, "rev-parse", "HEAD");
    const dir = realpathSync(s.root);
    const location = join(dir, id + "-" + (name === "." ? "root" : name));
    const branch = "feature-" + id;
    git(source, "worktree", "add", "-b", branch, location, base);
    const created = advance({ id, repo: name, dir: location, branch, base, head: base }, name + "-" + id);
    const binding = [
      "--repo",
      name,
      "--branch",
      branch,
      "--worktree",
      location,
      "--base",
      base,
      "--head",
      created.head,
    ];
    if (attach) ledger("attach", id, ...binding);
    else {
      ledger("open", "--id", id, "--title", id, ...binding, "--depth", "targeted", "--endpoint", "local");
      s.privateFile(
        ".workbench/specs/" + id + "/scope.md",
        "Verify this candidate.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      ledger("freeze", id);
    }
    return created;
  }
  function verifyArgs(candidate: Checkout, args: string[]) {
    return ["verify", "--task", candidate.id, "--repo", candidate.repo, "--cwd", candidate.dir, ...args];
  }
  function launch(candidate: Checkout, ...args: string[]) {
    const index = ++launchCount;
    const stdout = join(s.root, index + ".out");
    const stderr = join(s.root, index + ".err");
    const out = openSync(stdout, "w");
    const err = openSync(stderr, "w");
    let child: Bun.Subprocess;
    try {
      child = Bun.spawn([...verifyCommand, ...verifyArgs(candidate, args)], {
        cwd: s.work,
        env: s.env,
        stdout: out,
        stderr: err,
      });
    } finally {
      closeSync(out);
      closeSync(err);
    }
    started.add(child);
    const result = () => ({ out: readFileSync(stdout, "utf8"), err: readFileSync(stderr, "utf8") });
    return {
      child,
      result,
      finish: async () => {
        const code = await waitFor(
          "forge verify PID " + child.pid + " to exit",
          () => child.exitCode ?? (child.signalCode ? -1 : false),
        );
        return { code, ...result() };
      },
    };
  }
  function evidence(id: string): Evidence[] {
    const status = ledger("status", "--task", id, "--json");
    return status.events
      .filter((event: { event_type: string }) => event.event_type === "EVIDENCE_CAPTURED")
      .map((event: { payload_json: string; sha: string; repo: string; seq: number }) => ({
        ...JSON.parse(event.payload_json),
        sha: event.sha,
        repo: event.repo,
        seq: event.seq,
      }));
  }
  function markers(sha?: string): ProcessMarker[] {
    if (!existsSync(trace)) return [];
    const lines = readFileSync(trace, "utf8").split("\n");
    return lines
      .slice(0, -1)
      .map((line) => JSON.parse(line))
      .filter((entry) => !sha || entry.sha === sha);
  }
  async function observed(candidate: Checkout, count = 3) {
    return waitFor(candidate.head + " stage marker count " + count, () => {
      const entries = markers(candidate.head);
      return entries.length >= count && entries;
    });
  }
  function lease(candidate: Checkout) {
    for (const path of filesUnder(join(runs, candidate.id))) {
      if (!/[/]lease-[a-f0-9]+\.json$/.test(path)) continue;
      try {
        const owner = JSON.parse(readFileSync(path, "utf8")) as Lease;
        if (owner?.sha !== candidate.head) continue;
        const supervisor = path + "." + owner.token + ".supervisor";
        if (existsSync(supervisor))
          owner.supervisor_pid = JSON.parse(readFileSync(supervisor, "utf8")).supervisor_pid;
        return { path, value: owner };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    throw new Error("Missing verification lease for " + candidate.head);
  }
  return {
    s,
    call,
    configure,
    repo,
    checkout,
    advance,
    launch,
    evidence,
    markers,
    observed,
    runs,
    lease,
    blockIsolatedCheckout,
    createDetachedWriter: (sha: string) => writeFileSync(join(s.root, sha + ".writer"), ""),
    releaseDetachedWriter: (sha: string) => writeFileSync(join(s.root, sha + ".writer-release"), ""),
    hold: (sha: string) => writeFileSync(holding(sha), ""),
    signaled: (sha: string) => existsSync(signalSeen(sha)),
    release: (sha: string) => writeFileSync(gate(sha), ""),
    markFail: (sha: string) => writeFileSync(fail(sha), ""),
    readiness: (candidate: Checkout) =>
      call("ledger", "readiness", candidate.id, "--repo", candidate.repo, "--json").out,
    verify: (candidate: Checkout, ...args: string[]) =>
      s.run([...verifyCommand, ...verifyArgs(candidate, args)]),
    cleanup: async () => {
      for (const child of started) {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      }
      await Promise.all([...started].map((child) => child.exited));
      for (const { pid } of markers().reverse()) {
        if (!alive(pid)) continue;
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      }
      try {
        if (verification) verification.check();
      } finally {
        s.cleanup();
      }
    },
  };
}

type Result = { code: number; out: string; err: string };
function successful(result: Result) {
  if (result.code !== 0) throw new Error(result.out + result.err);
  return JSON.parse(result.out);
}

function expectSuperseded(result: Result) {
  expect(result.code).not.toBe(0);
  expect(result.out + result.err).toMatch(/superseded/i);
}

function expectOnlyPass(f: ReturnType<typeof fixture>, candidate: Checkout) {
  const passes = f
    .evidence(candidate.id)
    .filter(({ kind, status }) => kind === "verify" && status === "pass");
  expect(passes).toHaveLength(1);
  expect(passes[0]).toMatchObject({ sha: candidate.head, repo: candidate.repo });
  expect(f.readiness(candidate)).not.toContain("Missing completed verification");
  expect(successful(f.verify(candidate))).toMatchObject({
    ok: true,
    reused: true,
    receipt_seq: passes[0].seq,
    head: candidate.head,
  });
}

test(
  "full verification leases are scoped to task and repository while targeted checks proceed",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.repo("secondary");
      f.configure();
      const primary = f.checkout("scope");
      const anotherRepo = f.checkout("scope", "secondary", true);
      const anotherTask = f.checkout("parallel");
      const run = f.launch(primary);
      await f.observed(primary);
      const lease = f.lease(primary);
      expect(lease.path).not.toMatch(/verify-.*\.log$/);
      expect(lease.value).toMatchObject({ pid: run.child.pid, sha: primary.head, mode: "all" });
      expect(Number.isNaN(Date.parse(lease.value.started_at))).toBe(false);
      if (lease.value.supervisor_pid !== undefined) expect(alive(lease.value.supervisor_pid)).toBe(true);
      const otherRuns = [f.launch(anotherRepo), f.launch(anotherTask)];
      await Promise.all([f.observed(anotherRepo), f.observed(anotherTask)]);
      const targeted = f.verify(primary, "--kind", "test", "--", "bun", "-e", "process.exit(0)");
      expect(successful(targeted).ok).toBe(true);
      expect(f.evidence(primary.id)).toContainEqual(
        expect.objectContaining({ kind: "test", status: "pass", sha: primary.head }),
      );
      expect(f.lease(primary).value.token).toBe(lease.value.token);
      expect(run.child.exitCode).toBeNull();
      for (const item of [primary, anotherRepo, anotherTask]) f.release(item.head);
      for (const item of [run, ...otherRuns]) expect(successful(await item.finish()).ok).toBe(true);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "a newer SHA preempts a stubborn process tree and takes the sole slot without carrying old evidence",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("new-sha");
      f.hold(first.head);
      const old = f.launch(first);
      const tree = await f.observed(first);
      const next = f.advance(first, "next candidate");
      const replacement = f.launch(next, "--mode", "all");
      await f.observed(next);
      expect(tree.map(({ pid }) => alive(pid))).toEqual([false, false, false]);
      expectSuperseded(await old.finish());
      expect(
        f
          .evidence(first.id)
          .filter(
            ({ kind, sha, status }) =>
              kind === "verify" && sha === first.head && ["pass", "fail"].includes(status),
          ),
      ).toEqual([]);
      expect(f.readiness(next)).toContain("Missing completed verification");
      f.release(next.head);
      expect(successful(await replacement.finish())).toMatchObject({ ok: true, head: next.head });
      expectOnlyPass(f, next);
      const failing = f.advance(next, "business failure");
      f.markFail(failing.head);
      f.release(failing.head);
      expect(f.verify(failing).code).not.toBe(0);
      expect(f.evidence(failing.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", sha: failing.head, status: "fail" }),
      );
      expect(f.verify(failing).code).not.toBe(0);
      expect(f.markers(failing.head).filter(({ role }) => role === "stage")).toHaveLength(2);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "a newer isolated candidate preempts a process tree blocked in checkout preparation",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("blocked-preparation");
      f.blockIsolatedCheckout(first.head);
      const ready = Bun.spawnSync(["git", "rev-parse", "HEAD"], {
        cwd: first.dir,
        env: f.s.env,
        timeout: 3000,
      });
      expect(ready.exitCode, "Checkout Git shim readiness failed").toBe(0);
      expect(ready.stdout.toString().trim(), "Checkout Git shim readiness returned an unexpected HEAD").toBe(
        first.head,
      );
      const old = f.launch(first, "--isolated");
      const blockedTree = await f.observed(first);
      expect(blockedTree.map(({ role }) => role).sort()).toEqual(["git", "git-child", "git-grandchild"]);
      expect(f.lease(first).value.pid).toBe(old.child.pid);

      const next = f.advance(first, "replace blocked checkout preparation");
      const replacement = f.launch(next, "--isolated");
      await waitFor(
        "replacement to enter its stage before the previous checkout wait times out",
        () => {
          if (replacement.child.exitCode !== null || replacement.child.signalCode !== null) {
            const { out, err } = replacement.result();
            throw new Error(out + err);
          }
          return f.markers(next.head).length === 3;
        },
        10_000,
      );
      expect(blockedTree.map(({ pid }) => alive(pid))).toEqual([false, false, false]);
      expectSuperseded(await old.finish());
      expect(
        f
          .markers(first.head)
          .map(({ role }) => role)
          .sort(),
      ).toEqual(["git", "git-child", "git-grandchild"]);
      expect(
        f
          .evidence(first.id)
          .filter(
            ({ kind, sha, status }) =>
              kind === "verify" && sha === first.head && ["pass", "fail"].includes(status),
          ),
      ).toEqual([]);
      f.release(next.head);
      expect(successful(await replacement.finish())).toMatchObject({ ok: true, head: next.head });
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "an earlier replacement cannot supersede the current candidate after being resumed",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("ordered");
      f.hold(first.head);
      const oldest = f.launch(first);
      await f.observed(first);
      const second = f.advance(first, "second candidate");
      const earlier = f.launch(second);
      await waitFor("old stage receiving termination from the earlier replacement", () =>
        f.signaled(first.head),
      );
      earlier.child.kill("SIGSTOP");
      const third = f.advance(first, "third candidate");
      const latest = f.launch(third);
      await f.observed(third);
      earlier.child.kill("SIGCONT");
      expectSuperseded(await oldest.finish());
      expect((await earlier.finish()).code).not.toBe(0);
      expect(f.markers(second.head)).toEqual([]);
      expect(latest.child.exitCode).toBeNull();
      f.release(third.head);
      expect(successful(await latest.finish()).head).toBe(third.head);
      expect(f.markers(second.head)).toEqual([]);
      expectOnlyPass(f, third);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "an identical SHA fails fast, supports explicit replacement, and keeps the replacement lease",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const candidate = f.checkout("identical");
      const before = filesUnder(f.runs);
      const help = f.call("verify", "--help");
      expect(help.code).toBe(0);
      expect(help.out).toContain("--replace");
      expect(help.out).toMatch(/replace|supersed/i);
      expect(filesUnder(f.runs)).toEqual(before);
      expect(f.evidence(candidate.id)).toEqual([]);

      const original = f.launch(candidate);
      await f.observed(candidate);
      const previousLease = f.lease(candidate).value;
      const duplicate = await f.launch(candidate, "--mode", "all").finish();
      expect(duplicate.code).not.toBe(0);
      expect(duplicate.err).toMatch(/running|active|正在运行/i);
      for (const part of [
        String(original.child.pid),
        previousLease.started_at,
        candidate.id,
        candidate.repo,
        candidate.head,
        "--replace",
      ])
        expect(duplicate.err).toContain(part);
      expect(f.markers(candidate.head)).toHaveLength(3);
      expect(original.child.exitCode).toBeNull();
      expect(f.evidence(candidate.id)).toEqual([]);

      const replacement = f.launch(candidate, "--replace");
      await f.observed(candidate, 6);
      expectSuperseded(await original.finish());
      const replacementLease = f.lease(candidate).value;
      expect(replacementLease.token).not.toBe(previousLease.token);
      expect(replacementLease.pid).toBe(replacement.child.pid);
      expect((await f.launch(candidate).finish()).code).not.toBe(0);
      expect(f.readiness(candidate)).toContain("Missing completed verification");
      f.release(candidate.head);
      expect(successful(await replacement.finish()).ok).toBe(true);
      expectOnlyPass(f, candidate);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "a dead owner leaves recoverable task and slot leases and only one same-SHA contender starts",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const reservedLookingTask = f.checkout(".verify-slots");
      const artifacts = join(f.runs, reservedLookingTask.id);
      mkdirSync(artifacts, { recursive: true });
      const artifact = join(artifacts, "1.json");
      writeFileSync(artifact, "null");
      const candidate = f.checkout("stale");
      const initial = f.launch(candidate);
      const initialTree = await f.observed(candidate);
      const { path: leasePath, value: lease } = f.lease(candidate);
      expect(readFileSync(artifact, "utf8")).toBe("null");
      const slotDir = join(f.runs, "@verify-slots");
      const stale = [leasePath, ...filesUnder(slotDir)].map((path) => ({
        path,
        body: readFileSync(path),
      }));
      expect(stale.length).toBeGreaterThan(1);
      initial.child.kill("SIGKILL");
      await initial.finish();
      await waitFor("crashed verification's tree to exit", () => initialTree.every(({ pid }) => !alive(pid)));
      expect(alive(lease.pid)).toBe(false);
      // Preserve the observed crash state even when this platform performs opportunistic cleanup.
      for (const { path, body } of stale) {
        if (!existsSync(path)) writeFileSync(path, body);
      }

      const peer = f.checkout("other-task");
      const recovery = f.launch(peer);
      await f.observed(peer);
      f.release(peer.head);
      expect(successful(await recovery.finish()).head).toBe(peer.head);

      const contenders = [f.launch(candidate), f.launch(candidate, "--mode", "all")];
      await f.observed(candidate, 6);
      await waitFor("one duplicate to exit", () => contenders.some(({ child }) => child.exitCode !== null));
      expect(f.markers(candidate.head).filter(({ role }) => role === "stage")).toHaveLength(2);
      expect(f.lease(candidate).value.token).not.toBe(lease.token);
      f.release(candidate.head);
      const results = await Promise.all(contenders.map((run) => run.finish()));
      expect(results.map(({ code }) => code === 0).sort()).toEqual([false, true]);
      expect(results.find(({ code }) => code !== 0)?.err).toContain("--replace");
      expectOnlyPass(f, candidate);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test("instance resolution and doctor accept only optional positive integer slot limits", async () => {
  const f = fixture();
  try {
    f.repo(".");
    for (const max of [undefined, 1, 2]) {
      f.configure(max);
      expect(resolveInstance(f.s.work).verification.value.max_concurrent).toBe(max);
      const doctor = f.call("doctor", ".", "--json");
      expect(doctor.code, doctor.out + doctor.err).toBe(0);
    }
    for (const max of [0, -1, 1.5, "2", false]) {
      f.configure(max);
      expect(() => resolveInstance(f.s.work)).toThrow("extensions.verification.max_concurrent");
      const doctor = f.call("doctor", ".", "--json");
      expect(doctor.code).not.toBe(0);
      expect(doctor.out + doctor.err).toContain("extensions.verification.max_concurrent");
    }
    const contract = f.call("instance", "contract", "verification");
    expect(contract.code).toBe(0);
    expect(contract.out).toMatch(/max_concurrent:\s*[1-9]/);
    expect(contract.out).toMatch(/concurren|slot|槽位|并发/);
  } finally {
    await f.cleanup();
  }
});

async function waitForQueue(run: ReturnType<ReturnType<typeof fixture>["launch"]>) {
  await waitFor("slot queue diagnostic", () => {
    const { out, err } = run.result();
    if (queued.test(err)) return true;
    if (run.child.exitCode !== null || run.child.signalCode !== null) throw new Error(out + err);
    return false;
  });
}

function expectOneQueueReport(result: Result) {
  expect(result.err.split("\n").filter((line) => queued.test(line))).toHaveLength(1);
}

test(
  "an instance slot is shared across tasks and repos, and an interrupted waiter does not consume it",
  async () => {
    const f = fixture();
    const other = fixture();
    try {
      f.repo(".");
      f.repo("secondary");
      f.configure(1);
      other.repo(".");
      other.configure(1);
      const holder = f.checkout("holder");
      const waitingTask = f.checkout("waiting-task");
      const waitingRepo = f.checkout("waiting-repo", "secondary");
      const outside = other.checkout("outside");
      const original = f.launch(holder);
      await f.observed(holder);
      const stoppedWaiter = f.launch(waitingTask);
      const next = f.launch(waitingRepo);
      await Promise.all([waitForQueue(stoppedWaiter), waitForQueue(next)]);
      expect(f.markers(waitingTask.head)).toEqual([]);
      expect(f.markers(waitingRepo.head)).toEqual([]);

      const targeted = f.verify(holder, "--kind", "test", "--", "bun", "-e", "process.exit(0)");
      expect(successful(targeted).ok).toBe(true);
      const outsideRun = other.launch(outside);
      await other.observed(outside);
      other.release(outside.head);
      expect(successful(await outsideRun.finish()).ok).toBe(true);

      stoppedWaiter.child.kill("SIGTERM");
      const stopped = await stoppedWaiter.finish();
      expect(stopped.code).not.toBe(0);
      expectOneQueueReport(stopped);
      expect(f.markers(waitingTask.head)).toEqual([]);
      expect(f.markers(waitingRepo.head)).toEqual([]);
      original.child.kill("SIGTERM");
      expect((await original.finish()).code).not.toBe(0);

      await f.observed(waitingRepo);
      const waiting = f.launch(waitingTask);
      expect(f.markers(waitingTask.head)).toEqual([]);
      await waitForQueue(waiting);
      f.release(waitingRepo.head);
      const nextResult = await next.finish();
      expect(successful(nextResult).head).toBe(waitingRepo.head);
      expectOneQueueReport(nextResult);
      await f.observed(waitingTask);
      f.release(waitingTask.head);
      expect(successful(await waiting.finish()).head).toBe(waitingTask.head);
    } finally {
      await Promise.all([f.cleanup(), other.cleanup()]);
    }
  },
  processTestTimeout,
);

test(
  "an instance limit larger than one permits two stages and queues a third",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidates = ["capacity-first", "capacity-second", "capacity-third"].map((id) => f.checkout(id));
      const [first, second, third] = candidates;
      const a = f.launch(first);
      const b = f.launch(second);
      await Promise.all([f.observed(first), f.observed(second)]);
      const c = f.launch(third);
      await waitForQueue(c);
      expect(f.markers(third.head)).toEqual([]);
      f.release(second.head);
      expect(successful(await b.finish()).head).toBe(second.head);
      await f.observed(third);
      expect(a.child.exitCode).toBeNull();
      f.release(first.head);
      f.release(third.head);
      expect(successful(await a.finish()).head).toBe(first.head);
      const result = await c.finish();
      expect(successful(result).head).toBe(third.head);
      expectOneQueueReport(result);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "real test suite runner removes its temporary directory and worker on SHA preemption",
  async () => {
    const f = fixture();
    try {
      f.repo(".", true);
      f.configure(1, true);
      const initial = f.checkout("suite");
      const old = f.launch(initial);
      const workers = await f.observed(initial, 1);
      expect(workers[0].role).toBe("suite");
      const directories = readdirSync(f.s.root).filter((entry) => entry.startsWith("forge-test-suite-"));
      expect(directories).toHaveLength(1);
      const next = f.advance(initial, "new suite candidate");
      const replacement = f.launch(next);
      await f.observed(next, 1);
      expectSuperseded(await old.finish());
      expect(alive(workers[0].pid)).toBe(false);
      expect(existsSync(join(f.s.root, directories[0]))).toBe(false);
      f.release(next.head);
      expect(successful(await replacement.finish()).head).toBe(next.head);
      expect(readdirSync(f.s.root).filter((entry) => entry.startsWith("forge-test-suite-"))).toEqual([]);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

function resumeIfPresent(pid: number) {
  try {
    process.kill(pid, "SIGCONT");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

test.each(verificationModes)(
  "%s: a newer candidate reclaims the sole slot when both the owner and supervisor are stopped",
  async (mode) => {
    const f = fixture(mode);
    const suspended: number[] = [];
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("job-control");
      const peer = f.checkout("after-job-control");
      const original = f.launch(first);
      const tree = await f.observed(first);
      const {
        path,
        value: { pid, token, supervisor_pid: supervisor },
      } = f.lease(first);
      const registration = path + "." + token + ".supervisor";
      expect(pid).toBe(original.child.pid);
      if (!supervisor) throw new Error("Expected a registered supervisor for the active stage");
      const identity = Bun.spawnSync(["/bin/ps", "-o", "lstart=", "-p", String(supervisor)], {
        env: { LC_ALL: "C" },
      });
      expect(identity.exitCode).toBe(0);
      expect(JSON.parse(readFileSync(registration, "utf8"))).toEqual({
        supervisor_pid: supervisor,
        process_identity: identity.stdout.toString().trim().replace(/\s+/g, " "),
      });
      expect(statSync(registration).mode & 0o777).toBe(0o600);
      const registrationFiles = () => filesUnder(f.runs).filter((file) => file.startsWith(registration));
      expect(registrationFiles()).toEqual([registration]);
      suspended.push(pid, supervisor);

      for (const processId of suspended) process.kill(processId, "SIGSTOP");
      await waitFor("both verification processes to be suspended", () =>
        suspended.every((processId) =>
          /^[Tt]/.test(
            Bun.spawnSync(["/bin/ps", "-o", "stat=", "-p", String(processId)])
              .stdout.toString()
              .trim(),
          ),
        ),
      );
      expect(tree.every(({ pid: processId }) => alive(processId))).toBe(true);

      const next = f.advance(first, "new candidate after suspend");
      const replacement = f.launch(next);
      await f.observed(next);
      expect(tree.map(({ pid: processId }) => alive(processId))).toEqual([false, false, false]);
      expect(suspended.map(alive)).toEqual([false, false]);
      expect(registrationFiles()).toEqual([]);
      expect((await original.finish()).code).not.toBe(0);
      expect(
        f
          .evidence(first.id)
          .filter(
            ({ kind, sha, status }) =>
              kind === "verify" && sha === first.head && ["pass", "fail"].includes(status),
          ),
      ).toEqual([]);

      f.release(next.head);
      expect(successful(await replacement.finish())).toMatchObject({ ok: true, head: next.head });
      expect(filesUnder(f.runs).filter((file) => /lease-|[/]@verify-slots[/]/.test(file))).toEqual([]);
      f.release(peer.head);
      expect(successful(await f.launch(peer).finish())).toMatchObject({ ok: true, head: peer.head });
    } finally {
      try {
        suspended.forEach(resumeIfPresent);
      } finally {
        await f.cleanup();
      }
    }
  },
  processTestTimeout,
);

function processCoordinates(pid: number) {
  const [parent, group] = Bun.spawnSync(["/bin/ps", "-o", "ppid=,pgid=", "-p", String(pid)])
    .stdout.toString()
    .trim()
    .split(/\s+/)
    .map(Number);
  return { parent, group };
}

async function reparentWriter(f: ReturnType<typeof fixture>, candidate: Checkout) {
  const markers = await f.observed(candidate, 2);
  const stage = markers.find(({ role }) => role === "stage");
  const writer = markers.find(({ role }) => role === "writer");
  if (!stage || !writer) throw new Error("The stage and its detached output writer must both start");

  expect(processCoordinates(writer.pid)).toEqual({ parent: stage.pid, group: writer.pid });
  expect(processCoordinates(stage.pid).group).not.toBe(writer.pid);
  f.release(candidate.head);
  await waitFor("stage exit and reparenting of detached writer", () => {
    const { parent, group } = processCoordinates(writer.pid);
    return !alive(stage.pid) && parent > 0 && parent !== stage.pid && group === writer.pid;
  });
  expect(alive(writer.pid)).toBe(true);
  return writer.pid;
}

test(
  "new SHA preemption terminates a reparented writer holding the stage output pipes",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("detached-writer");
      f.createDetachedWriter(first.head);
      const original = f.launch(first);
      const writerPid = await reparentWriter(f, first);
      expect(original.child.exitCode).toBeNull();

      const next = f.advance(first, "replace stage with detached writer");
      const replacement = f.launch(next);
      await f.observed(next);
      expect(alive(writerPid)).toBe(false);
      expectSuperseded(await original.finish());
      expect(
        f
          .evidence(first.id)
          .filter(
            ({ kind, sha, status }) =>
              kind === "verify" && sha === first.head && ["pass", "fail"].includes(status),
          ),
      ).toEqual([]);
      f.release(next.head);
      expect(successful(await replacement.finish())).toMatchObject({ ok: true, head: next.head });
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "output drain timeout retains ordinary failure evidence when no candidate supersedes the run",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(1, false, 4_000);
      const candidate = f.checkout("writer-timeout");
      f.createDetachedWriter(candidate.head);
      const original = f.launch(candidate);
      const writerPid = await reparentWriter(f, candidate);
      const result = await original.finish();
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain("Verification output drain timed out after 4000 ms");
      expect(result.out + result.err).toContain("Detached writer retained its output pipe");
      expect(f.evidence(candidate.id)).toContainEqual(
        expect.objectContaining({
          kind: "verify",
          repo: candidate.repo,
          sha: candidate.head,
          status: "fail",
        }),
      );
      expect(alive(writerPid)).toBe(true);
      f.releaseDetachedWriter(candidate.head);
      await waitFor("independent writer to exit on fixture release", () => !alive(writerPid));
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test.each(verificationModes)(
  "%s: a stopped process with matching lease identity still needs the verification witness",
  async (mode) => {
    const f = fixture(mode);
    const ready = join(f.s.root, "unrelated-ready");
    const signaled = join(f.s.root, "unrelated-signal");
    const unrelated = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { writeFileSync } from "node:fs";
       for (const signal of ["SIGCONT", "SIGTERM", "SIGINT", "SIGHUP"])
         process.on(signal, () => writeFileSync(${JSON.stringify(signaled)}, signal));
       writeFileSync(${JSON.stringify(ready)}, "");
       await Bun.sleep(30_000);`,
      ],
      { cwd: f.s.work, env: f.s.env, stdout: "ignore", stderr: "ignore", detached: true },
    );
    try {
      f.repo(".");
      f.configure(1);
      const first = f.checkout("unrelated-owner");
      const original = f.launch(first);
      await f.observed(first);
      const { path, value } = f.lease(first);
      const witness = path + "." + value.token + ".owner";
      expect(existsSync(witness)).toBe(true);
      expect(value.pid).not.toBe(unrelated.pid);

      await waitFor("unrelated signal handlers to be installed", () => existsSync(ready), 2_000);
      unrelated.kill("SIGSTOP");
      const status = () =>
        Bun.spawnSync(["/bin/ps", "-o", "stat=,lstart=", "-p", String(unrelated.pid)], {
          env: { LC_ALL: "C" },
        })
          .stdout.toString()
          .trim();
      const identity = await waitFor(
        "unrelated process to stop with a readable start identity",
        () => {
          const [state, ...started] = status().split(/\s+/);
          return /^T/.test(state) && started.length > 0 && started.join(" ");
        },
        2_000,
      );
      const lease = JSON.parse(readFileSync(path, "utf8"));
      const modified = JSON.stringify({ ...lease, pid: unrelated.pid, process_identity: identity }) + "\n";
      writeFileSync(path, modified);

      const next = f.advance(first, "attempt to replace unrelated recorded process");
      const replacement = f.launch(next);
      await waitFor(
        "replacement to reject a paused process without the verification witness",
        () => replacement.child.exitCode !== null || replacement.child.signalCode !== null,
        6_000,
      );
      const result = await replacement.finish();
      expect(result.code).not.toBe(0);
      expect(result.err).toMatch(/cannot verify ownership.*paused verification process/i);
      expect(result.err).toContain(String(unrelated.pid));
      expect(readFileSync(path, "utf8")).toBe(modified);
      expect(existsSync(witness)).toBe(true);
      expect(status()).toMatch(/^T/);
      expect(existsSync(signaled)).toBe(false);
      expect(original.child.exitCode).toBeNull();
      expect(f.markers(next.head)).toEqual([]);
      expect(f.evidence(first.id)).toEqual([]);
    } finally {
      if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill("SIGKILL");
      await unrelated.exited;
      await f.cleanup();
    }
  },
  processTestTimeout,
);

function configureCleanup(
  f: ReturnType<typeof fixture>,
  runs_cleanup: Record<string, unknown>,
  verification?: Record<string, unknown>,
) {
  const file = join(f.s.work, ".workbench/workbench.yaml");
  const config = parse(readFileSync(file, "utf8"));
  config.extensions.runs_cleanup = runs_cleanup;
  if (verification) Object.assign(config.extensions.verification, verification);
  writeFileSync(file, stringify(config));
}

function runsBytes(root: string): number {
  return filesUnder(root).reduce((bytes, path) => {
    const info = statSync(path);
    return bytes + (info.isFile() ? info.size : 0);
  }, 0);
}

test.each([
  { triggers: ["before_verify"], delta: -1, active: true, deletes: false },
  { triggers: ["before_verify"], delta: 0, active: true, deletes: false },
  { triggers: ["before_verify"], delta: 1, active: true, deletes: true },
  { triggers: ["size_threshold"], delta: 1, active: true, deletes: true },
  { triggers: ["before_verify", "size_threshold"], delta: 1, active: true, deletes: true },
  { triggers: ["size_threshold"], delta: 1, active: false, deletes: true },
  { triggers: ["manual"], delta: 1, active: true, deletes: false },
  { triggers: undefined, delta: 1, active: false, deletes: false },
])(
  "T09 verify cleanup policy %j",
  async ({ triggers, delta, active, deletes }) => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidate = f.checkout("verifying");
      for (const id of ["terminal", "open"]) {
        expect(f.call("ledger", "open", "--id", id, "--title", id, "--endpoint", "investigation").code).toBe(
          0,
        );
        if (id === "terminal") expect(f.call("ledger", "close", id, "--no-archive").code).toBe(0);
      }
      const prefix = ".workbench/runs/";
      const terminal = f.s.privateFile(prefix + "terminal/cache", "terminal");
      const old = f.s.privateFile(prefix + "open/old/cache", "old");
      const newest = f.s.privateFile(prefix + "open/new/cache", "newest");
      const sibling = f.s.privateFile(prefix + "open/new/sibling", "sibling");
      utimesSync(old, 100, 100);
      utimesSync(newest, 200, 200);
      utimesSync(sibling, 50, 50);
      const kept = [
        f.s.privateFile(prefix + "terminal/node_modules/payload", "implicit"),
        f.s.privateFile(prefix + "terminal/extra", "extra"),
        f.s.privateFile(prefix + "terminal/receipt.md", "evidence"),
      ];
      if (triggers)
        configureCleanup(f, {
          triggers,
          allow_active_task_cleanup: active,
          warn_total_mb: 2,
          reclaimable_globs: ["**/cache", "**/sibling", "**/receipt.md"],
          extra_globs: ["extra"],
        });
      const filler = f.s.privateFile(prefix + "terminal/ordinary", "");
      truncateSync(filler, 2 * 1024 ** 2 + delta - runsBytes(f.runs));
      expect(runsBytes(f.runs)).toBe(2 * 1024 ** 2 + delta);
      const run = f.launch(candidate, "--mode", "all");
      await f.observed(candidate);
      expect(existsSync(terminal)).toBe(!deletes);
      expect(existsSync(old)).toBe(!(deletes && active));
      expect(readFileSync(newest, "utf8")).toBe("newest");
      expect(readFileSync(sibling, "utf8")).toBe("sibling");
      expect(kept.map((path) => readFileSync(path, "utf8"))).toEqual(["implicit", "extra", "evidence"]);
      f.release(candidate.head);
      const result = await run.finish();
      expect(successful(result)).toMatchObject({ ok: true, head: candidate.head });
      expect(f.evidence(candidate.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", status: "pass", sha: candidate.head }),
      );
      const reports = result.err.split("\n").filter((line) => /runs cleanup reclaimed/i.test(line));
      if (deletes) {
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatch(new RegExp((active ? 11 : 8) + " bytes"));
      } else expect(reports).toEqual([]);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "T06 actual scheduler ownership protects live terminal scope during manual and pre-verify cleanup",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const holder = f.checkout("holder");
      const peer = f.checkout("peer");
      const original = f.launch(holder);
      await f.observed(holder);
      const lease = f.lease(holder);
      const copy = readFileSync(lease.path, "utf8");
      // Represent terminal ownership while the real holder is still running.
      const db = new Ledger(f.s.work);
      try {
        db.db.query("UPDATE tasks SET status='CLOSED' WHERE task_id=?").run(holder.id);
      } finally {
        db.closeDb();
      }
      const path = f.s.privateFile(".workbench/runs/holder/cache", "live");
      const other = f.s.privateFile(".workbench/runs/peer/cache", "free");
      configureCleanup(f, {
        allow_active_task_cleanup: true,
        keep_recent: 0,
        warn_total_mb: 1,
        triggers: ["manual", "before_verify"],
        reclaimable_globs: ["**/*"],
      });
      const manual = f.call("ledger", "prune", "--heavy-runs", "--task", holder.id, "--apply", "--json");
      expect(manual.code, manual.out + manual.err).toBe(0);
      expect(readFileSync(path, "utf8")).toBe("live");
      expect(readFileSync(lease.path, "utf8")).toBe(copy);
      const filler = f.s.privateFile(".workbench/runs/peer/ordinary", "");
      truncateSync(filler, 2 * 1024 ** 2);
      const next = f.launch(peer);
      await f.observed(peer);
      expect(existsSync(other)).toBe(false);
      expect(readFileSync(path, "utf8")).toBe("live");
      expect(readFileSync(lease.path, "utf8")).toBe(copy);
      f.release(peer.head);
      expect(successful(await next.finish()).ok).toBe(true);
      const restore = new Ledger(f.s.work);
      try {
        restore.db.query("UPDATE tasks SET status='OPEN' WHERE task_id=?").run(holder.id);
      } finally {
        restore.closeDb();
      }
      f.release(holder.head);
      expect(successful(await original.finish()).ok).toBe(true);
      expect(f.evidence(holder.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", status: "pass" }),
      );
      configureCleanup(f, { allow_active_task_cleanup: true, keep_recent: 0, reclaimable_globs: ["cache"] });
      const after = f.call("ledger", "prune", "--active-caches", "--task", holder.id, "--apply", "--json");
      expect(after.code, after.out + after.err).toBe(0);
      expect(existsSync(path)).toBe(false);
      expect(f.evidence(holder.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", status: "pass" }),
      );
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "T10 invalid cleanup policy warns but unrelated invalid verification configuration still rejects",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const valid = f.checkout("valid");
      const invalid = f.checkout("invalid");
      const cache = f.s.privateFile(".workbench/runs/valid/cache", "keep");
      expect(
        f.call("ledger", "open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation")
          .code,
      ).toBe(0);
      expect(f.call("ledger", "close", "terminal", "--no-archive").code).toBe(0);
      const terminal = f.s.privateFile(".workbench/runs/terminal/cache", "reclaimable");
      truncateSync(f.s.privateFile(".workbench/runs/terminal/filler", ""), 2 * 1024 ** 2);
      configureCleanup(f, {
        triggers: ["before_verify"],
        warn_total_mb: 1,
        keep_recent: -1,
        reclaimable_globs: ["cache"],
      });
      const run = f.launch(valid);
      await f.observed(valid);
      f.release(valid.head);
      const result = await run.finish();
      expect(successful(result).ok).toBe(true);
      expect(result.err).toMatch(/warn.*cleanup|cleanup.*warn/i);
      expect(result.err).not.toMatch(/reclaimed [1-9]/i);
      expect(readFileSync(cache, "utf8")).toBe("keep");
      expect(readFileSync(terminal, "utf8")).toBe("reclaimable");
      expect(f.evidence(valid.id)).toContainEqual(
        expect.objectContaining({ status: "pass", kind: "verify" }),
      );
      configureCleanup(
        f,
        { triggers: ["before_verify"], keep_recent: 0, warn_total_mb: 1, reclaimable_globs: ["cache"] },
        { max_concurrent: 0 },
      );
      const rejected = await f.launch(invalid).finish();
      expect(rejected.code).not.toBe(0);
      expect(rejected.out + rejected.err).toContain("max_concurrent");
      expect(f.markers(invalid.head)).toEqual([]);
      expect(
        f.evidence(invalid.id).filter(({ kind, status }) => kind === "verify" && status === "pass"),
      ).toEqual([]);
      expect(readFileSync(terminal, "utf8")).toBe("reclaimable");
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test.each([false, true])(
  "T10 partial pre-verify cleanup failure preserves stage result (failed stage %s)",
  async (failStage) => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidate = f.checkout("verifying");
      expect(
        f.call("ledger", "open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation")
          .code,
      ).toBe(0);
      expect(f.call("ledger", "close", "terminal", "--no-archive").code).toBe(0);
      configureCleanup(f, { triggers: ["before_verify"], warn_total_mb: 1, reclaimable_globs: ["**/cache"] });
      const locked = f.s.privateFile(".workbench/runs/terminal/parent/cache", "first");
      const free = f.s.privateFile(".workbench/runs/terminal/cache", "second");
      const filler = f.s.privateFile(".workbench/runs/terminal/ordinary", "");
      truncateSync(filler, 2 * 1024 ** 2);
      const parent = join(f.runs, "terminal", "parent");
      chmodSync(parent, 0o555);
      try {
        if (failStage) f.markFail(candidate.head);
        const run = f.launch(candidate);
        await f.observed(candidate);
        expect(readFileSync(locked, "utf8")).toBe("first");
        expect(existsSync(free)).toBe(false);
        f.release(candidate.head);
        const result = await run.finish();
        const reports = result.err.split("\n").filter((line) => /runs cleanup reclaimed/i.test(line));
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatch(/reclaimed 6 bytes.*warn.*1 failed paths/i);
        expect(result.code === 0).toBe(!failStage);
        const report = JSON.parse(result.out);
        expect(report.ok).toBe(!failStage);
        expect(report.results).toMatchObject([{ stage: "probe", exit_code: failStage ? 3 : 0 }]);
        if (failStage)
          expect(report.results[0].output_excerpt).toContain("Fixture stage failed intentionally");
        expect(
          f.evidence(candidate.id).filter(({ kind, status }) => kind === "verify" && status === "pass"),
        ).toHaveLength(failStage ? 0 : 1);
        expect(f.evidence(candidate.id)).toContainEqual(
          expect.objectContaining({
            kind: "verify",
            status: failStage ? "fail" : "pass",
            sha: candidate.head,
            meta: expect.objectContaining({
              stages: [expect.objectContaining({ stage: "probe", exit_code: failStage ? 3 : 0 })],
            }),
          }),
        );
      } finally {
        chmodSync(parent, 0o755);
      }
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test.each([false, true])(
  "T09/T10 combined triggers check size once and apply at most once (measurement fault %s)",
  async (fault) => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidate = f.checkout("verifying");
      expect(
        f.call("ledger", "open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation")
          .code,
      ).toBe(0);
      expect(f.call("ledger", "close", "terminal", "--no-archive").code).toBe(0);
      configureCleanup(f, {
        triggers: ["before_verify", "size_threshold"],
        warn_total_mb: 1,
        reclaimable_globs: ["cache"],
      });
      const cache = f.s.privateFile(".workbench/runs/terminal/cache", "cache");
      const filler = f.s.privateFile(".workbench/runs/terminal/ordinary", "");
      truncateSync(filler, 2 * 1024 ** 2);
      const trace = join(f.s.root, "cleanup-count");
      const module = join(kit, "src/ledger/maintenance/heavy-runs.ts");
      const preload = f.s.privateFile(
        "../cleanup-count.ts",
        `
      import { mock } from "bun:test";
      import { appendFileSync } from "node:fs";
      import * as cleanup from ${JSON.stringify(module)};
      const real = {...cleanup};
      const trace = ${JSON.stringify(trace)};
      mock.module(${JSON.stringify(module)}, () => ({
        ...real,
        measureRuns(...args) {
          appendFileSync(trace, "measure\\n");
          if (${fault}) throw new Error("fixture measurement failed");
          return real.measureRuns(...args);
        },
        cleanupRuns(...args) {
          appendFileSync(trace, "cleanup\\n");
          return real.cleanupRuns(...args);
        },
      }));
    `,
      );
      f.release(candidate.head);
      const result = f.s.run([
        "bun",
        "--preload",
        preload,
        join(kit, "src/bin/cli.ts"),
        "verify",
        "--task",
        candidate.id,
        "--repo",
        candidate.repo,
        "--cwd",
        candidate.dir,
        "--mode",
        "all",
      ]);
      expect(successful(result).ok).toBe(true);
      expect(readFileSync(trace, "utf8").trim().split("\n")).toEqual(
        fault ? ["measure"] : ["measure", "cleanup"],
      );
      expect(existsSync(cache)).toBe(fault);
      expect(f.markers(candidate.head).some(({ role }) => role === "stage")).toBe(true);
      expect(f.evidence(candidate.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", status: "pass" }),
      );
      const reports = result.err.split("\n").filter((line) => /runs cleanup reclaimed/i.test(line));
      if (fault) {
        expect(result.err).toMatch(/warn.*cleanup/i);
        expect(reports).toEqual([]);
      } else {
        expect(reports).toHaveLength(1);
        expect(reports[0]).toMatch(/reclaimed 5 bytes/i);
      }
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "R1 verification validates stage, narrowing and fixture arguments before cleanup",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidate = f.checkout("verifying");
      expect(
        f.call("ledger", "open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation")
          .code,
      ).toBe(0);
      expect(f.call("ledger", "close", "terminal", "--no-archive").code).toBe(0);
      configureCleanup(f, { triggers: ["before_verify"], warn_total_mb: 1, reclaimable_globs: ["cache"] });
      const cache = f.s.privateFile(".workbench/runs/terminal/cache", "keep");
      truncateSync(f.s.privateFile(".workbench/runs/terminal/filler", ""), 2 * 1024 ** 2);
      for (const args of [
        ["--stage", "nonexistent"],
        ["--narrow-stage", "nonexistent"],
        ["--fixture-env", "FORGE_FIXTURE_INPUT=relative"],
      ]) {
        const rejected = await f.launch(candidate, ...args).finish();
        expect(rejected.code, rejected.out + rejected.err).not.toBe(0);
        expect(readFileSync(cache, "utf8")).toBe("keep");
        expect(rejected.err).not.toMatch(/runs cleanup reclaimed/i);
        expect(f.markers(candidate.head)).toEqual([]);
        expect(
          f.evidence(candidate.id).filter(({ kind, status }) => kind === "verify" && status === "pass"),
        ).toEqual([]);
      }
      f.release(candidate.head);
      expect(successful(await f.launch(candidate).finish()).ok).toBe(true);
      expect(existsSync(cache)).toBe(false);
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);

test(
  "R1 verification fixture inside reclaimable terminal cache survives automatic cleanup",
  async () => {
    const f = fixture();
    try {
      f.repo(".");
      f.configure(2);
      const candidate = f.checkout("verifying");
      expect(
        f.call("ledger", "open", "--id", "terminal", "--title", "terminal", "--endpoint", "investigation")
          .code,
      ).toBe(0);
      expect(f.call("ledger", "close", "terminal", "--no-archive").code).toBe(0);
      configureCleanup(f, { triggers: ["before_verify"], warn_total_mb: 1, reclaimable_globs: ["**/cache"] });
      const input = f.s.privateFile(".workbench/runs/terminal/cache/input", "fixture content");
      const free = f.s.privateFile(".workbench/runs/terminal/other/cache", "free");
      truncateSync(f.s.privateFile(".workbench/runs/terminal/filler", ""), 2 * 1024 ** 2);
      const run = f.launch(candidate, "--fixture-env", "FORGE_FIXTURE_INPUT=" + input, "--isolated");
      await f.observed(candidate);
      expect(readFileSync(input, "utf8")).toBe("fixture content");
      expect(existsSync(free)).toBe(false);
      f.release(candidate.head);
      const report = successful(await run.finish());
      expect(report.ok).toBe(true);
      expect(readFileSync(join(f.s.root, candidate.head + ".fixture-read"), "utf8")).toBe("fixture content");
      expect(f.evidence(candidate.id)).toContainEqual(
        expect.objectContaining({ kind: "verify", status: "pass", sha: candidate.head }),
      );
    } finally {
      await f.cleanup();
    }
  },
  processTestTimeout,
);
