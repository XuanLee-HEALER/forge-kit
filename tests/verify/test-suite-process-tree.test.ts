import { expect, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

function liveGroup(pid: number) {
  const result = Bun.spawnSync(["/bin/ps", "-p", String(pid), "-o", "pgid=,stat="]);
  const [group, status] = result.stdout.toString().trim().split(/\s+/);
  return status && !status.startsWith("Z") ? Number(group) : undefined;
}

function killIfRunning(pid: number) {
  if (!liveGroup(pid)) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitFor(ready: () => boolean, label: string) {
  const deadline = performance.now() + 8_000;
  while (!ready()) {
    if (performance.now() >= deadline) throw new Error("Timed out waiting for " + label);
    await Bun.sleep(20);
  }
}

test("interrupted suite kills a detached descendant that ignores SIGTERM", async () => {
  const s = sandbox();
  const ready = join(s.root, "detached-ready");
  const readPids = () =>
    existsSync(ready) ? (JSON.parse(readFileSync(ready, "utf8")) as [number, number]) : [];
  let runner: Bun.Subprocess | undefined;
  try {
    cpSync(join(kit, "scripts"), join(s.work, "scripts"), { recursive: true });
    symlinkSync(join(kit, "src"), join(s.work, "src"));
    symlinkSync(join(kit, "node_modules"), join(s.work, "node_modules"));
    mkdirSync(join(s.work, "tests/helpers"), { recursive: true });
    copyFileSync(join(kit, "tests/helpers/git-tool.ts"), join(s.work, "tests/helpers/git-tool.ts"));
    s.privateFile(
      "tests/detached.test.ts",
      `import { test } from "bun:test";
test("holds a detached process group", async () => {
  const child = Bun.spawn([process.execPath, "-e", \`
    import { renameSync, writeFileSync } from "node:fs";
    process.on("SIGTERM", () => {});
    const ready = process.env.READY;
    writeFileSync(ready + ".tmp", JSON.stringify([process.ppid, process.pid]));
    renameSync(ready + ".tmp", ready);
    setInterval(() => {}, 1000);
  \`], { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  await child.exited;
}, 30_000);
`,
    );

    runner = Bun.spawn([process.execPath, "scripts/test-all.ts", "tests/detached.test.ts"], {
      cwd: s.work,
      env: { ...s.env, READY: ready, FORGE_TEST_WORKERS: "1" },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    const suite = runner;
    await waitFor(() => existsSync(ready), "detached descendant readiness");
    const [worker, descendant] = readPids();
    const workerGroup = liveGroup(worker);
    expect(workerGroup).toBeDefined();
    expect(liveGroup(descendant)).toBe(descendant);
    expect(descendant).not.toBe(workerGroup);

    suite.kill("SIGTERM");
    await waitFor(() => suite.exitCode !== null || suite.signalCode !== null, "suite exit");
    expect(await suite.exited).not.toBe(0);
    expect(liveGroup(worker), "worker after suite exit").toBeUndefined();
    expect(liveGroup(descendant), "detached descendant after suite exit").toBeUndefined();
  } finally {
    try {
      if (runner?.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
      for (const pid of readPids()) killIfRunning(pid);
      await runner?.exited;
    } finally {
      s.cleanup();
    }
  }
}, 20_000);
