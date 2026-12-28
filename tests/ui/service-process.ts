/** Own a dedicated process group so CLI-launched service children cannot outlive the fixture. */
export function serviceProcess(argv: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = Bun.spawn(argv, { ...options, stdout: "pipe", stderr: "pipe", detached: true });
  const stdout = new Response(child.stdout).text();
  const stderr = new Response(child.stderr).text();

  function signalGroup(signal: NodeJS.Signals | 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  }

  // Explicit process.exit skips async finally blocks. Signal only this fixture's private group.
  const onExit = () => signalGroup("SIGKILL");
  process.on("exit", onExit);

  const outcome = child.exited.then(async (code) => {
    // A launcher may exit before the server, especially when interrupted during startup.
    if (signalGroup(0)) {
      signalGroup("SIGKILL");
      const deadline = performance.now() + 5000;
      while (signalGroup(0) && performance.now() < deadline) await Bun.sleep(20);
      if (signalGroup(0)) throw new Error("Fixture service process group did not exit");
    }
    process.off("exit", onExit);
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
