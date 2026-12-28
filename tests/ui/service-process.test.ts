import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildUi } from "../../scripts/build-ui";
import { kit, sandbox } from "../helpers/sandbox";
import { serviceProcess } from "./service-process";

function origin() {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const url = `http://127.0.0.1:${server.port}`;
  server.stop(true);
  return url;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}

function reclaimProbeGroup(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid probe service PID");
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function health(url: string) {
  return fetch(url + "/api/health", { signal: AbortSignal.timeout(200), proxy: "" })
    .then((result) => result.json() as Promise<{ pid: number }>)
    .catch(() => null);
}

async function until(check: () => Promise<boolean>) {
  const deadline = performance.now() + 5000;
  do {
    if (await check()) return;
    await Bun.sleep(20);
  } while (performance.now() < deadline);
  throw new Error("Fixture service lifecycle did not converge");
}

test("U1 owned direct and CLI service processes exit normally, after assertion, before readiness, on process exit, and on interruption", async () => {
  const f = sandbox();
  const dist = join(f.root, "dist");
  const env = { ...f.env, FORGE_KIT_ROOT: f.root, FORGE_UI_REGISTRY: join(f.root, "registry.json") };
  const direct = (url: string) => [process.execPath, join(dist, "ui-server.js"), "--port", new URL(url).port];
  const cli = (url: string) => [
    process.execPath,
    join(kit, "src/bin/cli.ts"),
    "ui",
    "serve",
    "--port",
    new URL(url).port,
  ];
  let unrelated: ReturnType<typeof serviceProcess> | undefined;
  try {
    copyFileSync(join(kit, "kit.toml"), join(f.root, "kit.toml"));
    await buildUi(kit, dist);
    const unrelatedUrl = origin();
    unrelated = serviceProcess(direct(unrelatedUrl), { cwd: f.root, env });
    await until(async () => (await health(unrelatedUrl))?.pid === unrelated!.child.pid);
    for (const argv of [direct, cli]) {
      for (const mode of [
        "normal",
        "assertion",
        "before-ready",
        "startup-failure",
        "early-exit",
        "interrupt",
        "terminate",
      ]) {
        const url = origin();
        // The real server fails during startup when its required assets are missing.
        const broken = join(f.root, "broken");
        if (mode === "startup-failure") {
          mkdirSync(join(broken, "dist"), { recursive: true });
          copyFileSync(join(f.root, "kit.toml"), join(broken, "kit.toml"));
          copyFileSync(join(dist, "ui-server.js"), join(broken, "dist/ui-server.js"));
        }
        const command = argv(url).map((arg) =>
          mode === "startup-failure" ? arg.replace(dist, join(broken, "dist")) : arg,
        );
        const probeEntry = join(import.meta.dir, "service-process-probe.ts");
        let probeArgs = [probeEntry, mode, url, ...command];
        if (mode === "interrupt" || mode === "terminate") {
          // Exercise the direct bun test runner, outside the suite wrapper.
          const testEntry = join(f.root, "service-interrupt.test.ts");
          writeFileSync(
            testEntry,
            `import { test } from "bun:test";
import { runServiceProbe } from ${JSON.stringify(probeEntry)};
test("U1 interruption", () => runServiceProbe(${JSON.stringify(mode)}, ${JSON.stringify(url)}, ${JSON.stringify(command)}));
`,
          );
          probeArgs = ["test", testEntry, "--timeout", "12000"];
        }
        const probe = Bun.spawn([process.execPath, ...probeArgs], {
          cwd: f.root,
          env: { ...env, ...(mode === "startup-failure" ? { FORGE_KIT_ROOT: broken } : {}) },
          stdout: "pipe",
          stderr: "pipe",
        });
        const [code, stdout, stderr] = await Promise.all([
          probe.exited,
          new Response(probe.stdout).text(),
          new Response(probe.stderr).text(),
        ]);
        const [launch, ready] = stdout
          .trim()
          .split("\n")
          .filter((line) => line.startsWith("{"))
          .map((line) => JSON.parse(line));
        try {
          const injected = mode === "assertion" || mode === "before-ready";
          const exitCodes: Record<string, number> = { "early-exit": 23, interrupt: 130, terminate: 143 };
          const expectedCode = exitCodes[mode];
          expect(code).toBe(expectedCode ?? (injected ? 1 : 0));
          if (injected) expect(stderr).toContain("U1 injected");
          expect(launch.launched).toBeGreaterThan(0);
          if (mode === "startup-failure" || mode === "before-ready") {
            expect(ready).toBeUndefined();
          } else {
            expect(ready.healthy).toBeGreaterThan(0);
            if (argv === direct) expect(ready.healthy).toBe(launch.launched);
            else expect(ready.healthy).not.toBe(launch.launched);
          }
          expect(alive(launch.launched)).toBe(false);
          if (ready) expect(alive(ready.healthy)).toBe(false);
          expect(await health(url)).toBeNull();
          expect((await health(unrelatedUrl))?.pid).toBe(unrelated.child.pid);
        } finally {
          // A failing regression must still reclaim the service owned by this probe.
          // These checks run only after the assertions have captured the exit state.
          if (launch && (alive(launch.launched) || (ready && alive(ready.healthy)))) {
            reclaimProbeGroup(launch.launched);
            await until(async () => !alive(launch.launched) && (!ready || !alive(ready.healthy)));
          }
        }
      }
    }
  } finally {
    await unrelated?.stop();
    f.cleanup();
    expect(existsSync(f.root)).toBe(false);
  }
}, 60_000);
