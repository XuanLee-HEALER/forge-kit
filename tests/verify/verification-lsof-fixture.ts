import { expect, spyOn, test } from "bun:test";
import * as childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verificationLogDirectory } from "../../src/verification-runtime/execution/verification-log";
import {
  resumeVerificationOwner,
  resumeVerificationSupervisor,
  verificationProcessIdentity,
  verifyPausedVerificationOwner,
} from "../../src/verification-runtime/execution/verification-process-identity";

// Only this subprocess replaces the system-tool invocation boundary. All fixture signal targets are owned children.
test("T02/T03 failing lsof evidence preserves logs and paused processes through public callers", async () => {
  const root = mkdtempSync(join(tmpdir(), "forge-lsof-fixture-"));
  const directory = verificationLogDirectory(root, 1);
  const exited = Bun.spawn([process.execPath, "-e", "process.exit(0)"]);
  await exited.exited;
  const path = join(directory, `verify-${randomUUID()}.${exited.pid}.active`);
  writeFileSync(path, "fixture contents");
  utimesSync(path, new Date(0), new Date(0));
  const writer = Bun.spawn([process.execPath, "-e", 'console.log("ready"); await Bun.sleep(30_000)'], {
    stdout: "pipe",
  });
  const original = childProcess.spawnSync;
  const locate = spyOn(Bun, "which");
  const run = spyOn(childProcess, "spawnSync");
  try {
    const reader = writer.stdout.getReader();
    try {
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("ready\n");
    } finally {
      reader.releaseLock();
    }
    const identity = verificationProcessIdentity(writer.pid)!;
    expect(identity).toBeTruthy();
    writer.kill("SIGSTOP");
    const state = () =>
      original("/bin/ps", ["-o", "stat=", "-p", String(writer.pid)], { encoding: "utf8" }).stdout.trim();
    const until = Date.now() + 2000;
    while (!state().startsWith("T") && Date.now() < until) await Bun.sleep(10);
    expect(state()).toMatch(/^T/);
    for (const response of [
      undefined,
      { status: null, stdout: "", stderr: "", error: new Error("unavailable") },
      {
        status: null,
        stdout: `${writer.pid}\n`,
        stderr: "",
        error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
      },
      { status: null, stdout: "", stderr: "" },
      { status: 1, stdout: "", stderr: "diagnostic" },
      { status: 1, stdout: `${writer.pid}\n`, stderr: "" },
      { status: 0, stdout: `${writer.pid}extra\n`, stderr: "" },
    ]) {
      let locations = 0;
      let probes = 0;
      locate.mockImplementation(() => {
        locations++;
        return response ? "/usr/sbin/lsof" : null;
      });
      run.mockImplementation(((
        command: string,
        args: string[],
        options: childProcess.SpawnSyncOptionsWithStringEncoding,
      ) => {
        if (command !== "/bin/sh") return original(command, args, options);
        probes++;
        expect(options.timeout).toBe(1000);
        expect(args.slice(-2)).toEqual(["--", path]);
        return { ...response, signal: null };
      }) as typeof original);
      verificationLogDirectory(root, 1);
      expect(readFileSync(path, "utf8")).toBe("fixture contents");
      expect(() => verifyPausedVerificationOwner(writer.pid, identity, path)).toThrow(
        "Cannot verify ownership of paused verification process PID",
      );
      resumeVerificationOwner(writer.pid, identity, path);
      resumeVerificationSupervisor(writer.pid, identity, path);
      expect(state()).toMatch(/^T/);
      expect(locations).toBe(4);
      expect(probes).toBe(response ? 4 : 0);
    }
    let probes = 0;
    locate.mockReturnValue("/usr/sbin/lsof");
    run.mockImplementation(((
      command: string,
      args: string[],
      options: childProcess.SpawnSyncOptionsWithStringEncoding,
    ) => {
      if (command !== "/bin/sh") return original(command, args, options);
      probes++;
      const queried = args[args.indexOf("-p") + 1];
      return {
        status: queried === String(exited.pid) ? 1 : 0,
        stdout: queried === String(exited.pid) ? "" : queried + "\n",
        stderr: "",
        signal: null,
      };
    }) as typeof original);
    verificationLogDirectory(root, 1);
    expect(existsSync(path)).toBe(false);
    expect(probes).toBe(1);
    expect(() => verifyPausedVerificationOwner(writer.pid, identity, path)).not.toThrow();
    resumeVerificationSupervisor(writer.pid, identity, path);
    const continued = Date.now() + 2000;
    while (state().startsWith("T") && Date.now() < continued) await Bun.sleep(10);
    expect(state()).not.toMatch(/^T/);
  } finally {
    run.mockRestore();
    locate.mockRestore();
    if (writer.exitCode === null) writer.kill("SIGKILL");
    await writer.exited;
    rmSync(root, { recursive: true, force: true });
  }
}, 10_000);
