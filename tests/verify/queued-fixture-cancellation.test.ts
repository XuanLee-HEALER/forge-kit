import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { changeSelectionFixture } from "./change-selection-fixture";

test("a SIGTERM-cancelled queued verification leaves no temporary fixture copies", async () => {
  const f = changeSelectionFixture(["holder", "waiter"]);
  const { s } = f;
  const children: Bun.Subprocess[] = [];
  const ready = join(s.root, "holder-ready");
  const release = join(s.root, "holder-release");
  const waiterTmp = join(s.root, "waiter-tmp");
  const waitFor = async (label: string, condition: () => boolean) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (condition()) return;
      await Bun.sleep(25);
    }
    throw new Error("Timed out waiting for " + label);
  };
  try {
    const candidateRepo = (name: string) =>
      f.repo(name, undefined, (dir) => {
        f.write(dir, "tracked.txt", name);
        return f.commit(dir, name, ["tracked.txt"]);
      });
    const holder = candidateRepo("holder");
    const waiter = candidateRepo("waiter");
    f.open([holder], "holder");
    f.open([waiter], "waiter");
    const waiterStarted = join(s.root, "waiter-started");
    const probe = `
      import { existsSync, readFileSync, writeFileSync } from "node:fs";
      if (readFileSync("tracked.txt", "utf8") === "holder") {
        writeFileSync(${JSON.stringify(ready)}, "ready");
        while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(25);
      } else {
        writeFileSync(${JSON.stringify(waiterStarted)}, "started");
      }
    `;
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({
        ...config,
        extensions: {
          actions: { probe: { purpose: "verify", cwd: ".", argv: ["bun", "-e", probe], inputs: [] } },
          stages: { probe: { action: "probe" } },
          verification: { stages: ["probe"], max_concurrent: 1, timeout_ms: 60_000 },
        },
      }),
    );
    const input = s.privateFile("fixture.txt", "fixture content");
    mkdirSync(waiterTmp);
    function launch(
      candidate: ReturnType<typeof candidateRepo>,
      env: Record<string, string>,
      ...args: string[]
    ) {
      const child = Bun.spawn(
        [
          process.execPath,
          f.cli,
          "verify",
          "--task",
          candidate.name,
          "--repo",
          candidate.name,
          "--cwd",
          candidate.dir,
          "--mode",
          "all",
          "--isolated",
          ...args,
        ],
        { cwd: s.work, env, stdout: "pipe", stderr: "pipe" },
      );
      children.push(child);
      return child;
    }
    const first = launch(holder, s.env);
    await waitFor("holder stage", () => existsSync(ready));
    const cancelled = launch(
      waiter,
      { ...s.env, TMPDIR: waiterTmp },
      "--fixture-env",
      "FORGE_FIXTURE_INPUT=" + input,
    );
    const reader = cancelled.stderr.getReader();
    let err = "";
    const drain = (async () => {
      const decoder = new TextDecoder();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        err += decoder.decode(value, { stream: true });
      }
      err += decoder.decode();
    })();
    await waitFor("waiter queue diagnostic", () => {
      if (cancelled.exitCode !== null || cancelled.signalCode !== null) throw new Error(err);
      return /queue|waiting|排队|等待/i.test(err);
    });
    expect(existsSync(waiterStarted)).toBe(false);
    cancelled.kill("SIGTERM");
    await waitFor(
      "cancelled waiter exit",
      () => cancelled.exitCode !== null || cancelled.signalCode !== null,
    );
    await drain;
    expect(await cancelled.exited).not.toBe(0);
    expect(existsSync(waiterStarted)).toBe(false);
    expect(readdirSync(waiterTmp)).toEqual([]);
    expect(readFileSync(input, "utf8")).toBe("fixture content");
    writeFileSync(release, "");
    await waitFor("holder exit", () => first.exitCode !== null || first.signalCode !== null);
    expect(first.exitCode).toBe(0);
  } finally {
    writeFileSync(release, "");
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    await Promise.all(children.map((child) => child.exited));
    s.cleanup();
  }
}, 90_000);
