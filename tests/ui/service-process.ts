/** Own a dedicated process group so CLI-launched service children cannot outlive the fixture. */
export function serviceProcess(argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = Bun.spawn(argv, { ...options, stdout: "pipe", stderr: "pipe", detached: true });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();

  // During a synchronous exit callback Bun cannot reap its child. Darwin reports
  // zombie-only groups as EPERM; inspect the owned group's process states to
  // distinguish completed termination from a genuinely live process.
  function groupRunning() {
    const result = Bun.spawnSync(["/bin/ps", "-axo", "pgid=,stat="]);
    if (result.exitCode !== 0) throw new Error("Could not inspect fixture service process group");
    return result.stdout
      .toString()
      .split("\n")
      .some((line) => {
        const [group, state] = line.trim().split(/\s+/);
        return Number(group) === child.pid && state !== undefined && !state.startsWith("Z");
      });
  }

  function signalGroup(signal: NodeJS.Signals | 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH" || (code === "EPERM" && !groupRunning())) return false;
      throw error;
    }
  }

  // process.exit bypasses asynchronous finally blocks. Keep the owner alive
  // until all members of its private group have terminated.
  function onExit() {
    child.kill();
    const deadline = performance.now() + 1000;
    while (groupRunning() && performance.now() < deadline) Bun.spawnSync(["/bin/sleep", "0.02"]);
    if (groupRunning()) {
      signalGroup("SIGKILL");
      const forcedDeadline = performance.now() + 5000;
      while (groupRunning() && performance.now() < forcedDeadline) Bun.spawnSync(["/bin/sleep", "0.02"]);
    }
    if (groupRunning()) throw new Error("Fixture service process group did not exit");
  }

  const onInterrupt = () => interrupt(130);
  const onTerminate = () => interrupt(143);
  function interrupt(code: number) {
    void stop().then(
      () => process.exit(code),
      (error) => {
        console.error(error);
        process.exit(1);
      },
    );
  }

  process.on("exit", onExit);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);

  const outcome = child.exited.then(async (code) => {
    // A launcher may exit before the server, especially when interrupted during startup.
    if (signalGroup(0)) {
      signalGroup("SIGKILL");
      const deadline = performance.now() + 5000;
      while (signalGroup(0) && performance.now() < deadline) await Bun.sleep(20);
      if (signalGroup(0)) throw new Error("Fixture service process group did not exit");
    }
    process.off("exit", onExit);
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    return [code, await stdout, await stderr] as const;
  });
  async function stop() {
    if (child.exitCode === null) child.kill();
    const fallback = setTimeout(() => signalGroup("SIGKILL"), 1000);
    try {
      return await outcome;
    } finally {
      clearTimeout(fallback);
    }
  }

  return { child, outcome, stop };
}
