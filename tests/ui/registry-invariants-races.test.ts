import { expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Registry } from "../../src/instance-registry/registry";
import { sha256Hex } from "../../src/shared/hash";
import { adminFixture, sourceEntry } from "./admin-fixture";

async function waitForMarker(path: string, child: ReturnType<typeof Bun.spawn>) {
  const deadline = performance.now() + 4000;
  while (!existsSync(path)) {
    if (child.exitCode !== null || performance.now() >= deadline)
      throw new Error("Missing registry lock barrier");
    await Bun.sleep(5);
  }
}

test("R05 competing CLI prune rechecks absence, restored roots and replaced IDs after a concurrent register", async () => {
  const f = adminFixture();
  let writer: ReturnType<typeof Bun.spawn> | undefined;
  let cleaner: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const gone = f.workspace("gone", "Gone");
    const restored = f.workspace("restored", "Restored");
    const older = f.workspace("older", "Replacement");
    const newer = f.workspace("newer", "Replacement");
    const live = f.workspace("live", "Live");
    const added = f.workspace("added", "Added");
    for (const cwd of [gone, restored, older, live]) f.ok(["ui", "register"], { cwd });
    const before = f.read();
    before.service.port = 4319;
    f.write(before);
    for (const path of [gone, restored, older]) rmSync(path, { recursive: true });

    const replacement: Registry = {
      ...before,
      instances: before.instances.map((entry) =>
        entry.root === older
          ? {
              ...entry,
              root: newer,
              registered_at: "2026-02-01T00:00:00Z",
              last_seen_at: "2026-02-01T00:00:00Z",
            }
          : entry,
      ),
    };

    const held = join(f.root, "writer-held");
    const busy = join(f.root, "prune-busy");
    const release = join(f.root, "writer-release");
    const update = join(f.root, "replacement.json");
    writeFileSync(update, JSON.stringify(replacement));
    const probe = join(f.root, "registry-lock-probe.ts");
    const atomicModule = join(import.meta.dir, "../../src/shared/fs-safe.ts");
    writeFileSync(
      probe,
      `
import { Database } from "bun:sqlite";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { atomicWriteFile } from ${JSON.stringify(atomicModule)};
const run = Database.prototype.run;
Database.prototype.run = function(sql, ...args) {
  if (sql !== "BEGIN IMMEDIATE;" || !this.filename.endsWith("ui-registry.json.lock.sqlite")) {
    return run.call(this, sql, ...args);
  }
  if (process.env.REGISTRY_PROBE === "writer") {
    const result = run.call(this, sql, ...args);
    writeFileSync(${JSON.stringify(held)}, "");
    const deadline = performance.now() + 4500;
    while (!existsSync(${JSON.stringify(release)})) {
      if (performance.now() >= deadline) throw new Error("Registry writer barrier timed out");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
    // Publish a fixture generation under the same actual registry writer lock.
    // The public register command then merges its concurrent new registration.
    atomicWriteFile(process.env.FORGE_UI_REGISTRY, readFileSync(${JSON.stringify(update)}));
    return result;
  }
  // Establish actual contention before entering the ordinary blocking acquisition.
  run.call(this, "PRAGMA busy_timeout = 0;");
  let blocked = false;
  try {
    run.call(this, sql, ...args);
  } catch (error) {
    if (error.code !== "SQLITE_BUSY") throw error;
    blocked = true;
  } finally {
    run.call(this, "PRAGMA busy_timeout = 5000;");
  }
  if (!blocked) throw new Error("Expected competing registry writer lock");
  writeFileSync(${JSON.stringify(busy)}, "");
  return run.call(this, sql, ...args);
};
`,
    );
    const command = (role: string, cwd: string, args: string[]) =>
      Bun.spawn([process.execPath, "--preload", probe, sourceEntry, "ui", ...args], {
        cwd,
        env: { ...f.env, REGISTRY_PROBE: role },
        stdout: "pipe",
        stderr: "pipe",
      });
    writer = command("writer", added, ["register"]);
    await waitForMarker(held, writer);
    cleaner = command("cleaner", live, ["prune"]);
    await waitForMarker(busy, cleaner);

    // The cleaner has observed missing roots and attempted to lock the registry.
    // Restore one directory and let the writer publish its newer generation.
    f.workspace("restored", "Restored");
    const files = [restored, newer, live, added].map((root) => join(root, ".workbench/workbench.yaml"));
    const hashes = files.map((path) => sha256Hex(readFileSync(path)));
    writeFileSync(release, "");
    const [writerCode, cleanerCode] = await Promise.all([writer.exited, cleaner.exited]);
    expect(writerCode).toBe(0);
    expect(cleanerCode).toBe(0);
    expect(await new Response(cleaner.stdout as ReadableStream).text()).toContain(
      "Removed 1 offline Forge UI registration(s).",
    );

    const result = f.read();
    const concurrent = result.instances.find((entry) => entry.root === added);
    expect(concurrent).toMatchObject({ id: "added", name: "Added", root: added });
    expect(result).toEqual({
      ...replacement,
      instances: [...replacement.instances.filter((entry) => entry.root !== gone), concurrent!],
    });
    expect(files.map((path) => sha256Hex(readFileSync(path)))).toEqual(hashes);
    for (const path of [gone, older]) expect(existsSync(path)).toBe(false);
    for (const path of [restored, newer, live, added]) expect(existsSync(path)).toBe(true);
  } finally {
    for (const child of [writer, cleaner]) {
      if (child && child.exitCode === null) child.kill();
      await child?.exited;
    }
    f.cleanup();
  }
}, 15_000);
