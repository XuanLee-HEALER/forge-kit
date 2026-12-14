import { expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { httpFixture } from "./http-fixture";
import { externalWriter } from "./sse-fixture";

test("S01/S02 controlled fetch and frame deadlines preserve SSE fixture behavior", () => {
  // The controlled clock and fetch live in a separate Bun process so real SSE tests retain their timers.
  const probe = join(import.meta.dir, "sse-fixture-probe.ts");
  const result = Bun.spawnSync([process.execPath, "test", probe], { timeout: 10_000 });
  const report = result.stdout.toString() + result.stderr.toString();
  expect(result.exitCode, report).toBe(0);
  expect(report).toMatch(/\b[1-9]\d* pass/);
}, 12_000);

test("S04 external writer passes the guard timeout to real children and reports stderr on failure", async () => {
  const f = httpFixture();
  const { path } = f.workspace("writer");
  const spawn = spyOn(Bun, "spawnSync");
  try {
    const marker = join(path, "writer-observed");
    externalWriter(f, path, "await Bun.write(args[0], 'written');", [marker]);
    expect(readFileSync(marker, "utf8")).toBe("written");
    expect(spawn.mock.calls[0][1]).toMatchObject({ cwd: path, timeout: 8000 });

    expect(() =>
      externalWriter(f, path, "console.error('fixture writer failed'); process.exitCode = 7;"),
    ).toThrow("fixture writer failed");
    expect(spawn.mock.calls[1][1]).toMatchObject({ cwd: path, timeout: 8000 });
    expect(spawn.mock.results[1]).toMatchObject({ value: { exitCode: 7 } });
  } finally {
    spawn.mockRestore();
    await f.close();
  }
});
