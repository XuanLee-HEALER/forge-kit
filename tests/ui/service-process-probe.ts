import { strict as assert } from "node:assert";
import { serviceProcess } from "./service-process";

export async function runServiceProbe(mode: string, origin: string, argv: string[]) {
  const service = serviceProcess(argv, { cwd: process.cwd(), env: process.env });
  console.log(JSON.stringify({ launched: service.child.pid }));
  try {
    if (mode === "before-ready") assert.fail("U1 injected before-ready failure");
    let health: { pid: number } | undefined;
    const deadline = performance.now() + 5000;
    while (service.child.exitCode === null && performance.now() < deadline) {
      try {
        const response = await fetch(origin + "/api/health", { signal: AbortSignal.timeout(200), proxy: "" });
        if (response.ok) {
          health = await response.json();
          break;
        }
      } catch {
        // The service may still be starting.
      }
      await Bun.sleep(20);
    }
    if (mode === "startup-failure") {
      assert.equal(health, undefined);
      assert.notEqual((await service.outcome)[0], 0);
    } else {
      assert.ok(health);
      console.log(JSON.stringify({ healthy: health.pid }));
      if (mode === "early-exit") process.exit(23);
      if (mode === "interrupt" || mode === "terminate") {
        process.kill(process.pid, mode === "interrupt" ? "SIGINT" : "SIGTERM");
        // Keep this probe in the middle of its work until the signal handler exits.
        await Bun.sleep(10_000);
        assert.fail("U1 signal did not exit");
      }
      if (mode === "assertion") assert.fail("U1 injected assertion");
    }
  } finally {
    await service.stop();
  }
}

if (import.meta.main) {
  const [mode, origin, ...argv] = process.argv.slice(2);
  await runServiceProbe(mode, origin, argv);
}
