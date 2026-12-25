import { expect } from "bun:test";
import { join } from "node:path";
import type { RexFixture } from "./fixture";

function lua(value: unknown): string {
  if (value === null || value === undefined) return "nil";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (typeof value === "string")
    return (
      '"' +
      value.replace(/[\x00-\x1f"\\]/g, (char) => `\\${String(char.charCodeAt(0)).padStart(3, "0")}`) +
      '"'
    );
  if (Array.isArray(value)) return `{${value.map(lua).join(",")}}`;
  if (typeof value === "object")
    return `{${Object.entries(value)
      .map(([key, val]) => `[${lua(key)}]=${lua(val)}`)
      .join(",")}}`;
  throw new Error("Unsupported fixture value");
}

export function actionMock(f: RexFixture, scenario: Record<string, unknown> & { action: string }) {
  const executable = Bun.which("lua");
  expect(executable, "Lua is required to exercise the actual installed managed Actions").not.toBeNull();
  const data = f.privateFile("../lua-scenario.lua", `return ${lua(scenario)}\n`);
  const harness = join(import.meta.dir, "approval-navigation-mock.lua");
  f.setMock(`
    if (args[0] !== "do" || args[1] !== ${JSON.stringify(scenario.action)} || args[2] !== "--args") process.exit(2);
    if (JSON.stringify(JSON.parse(args[3])) !== ${JSON.stringify(JSON.stringify(scenario.args ?? { cwd: scenario.root }))}) process.exit(3);
    const r = Bun.spawnSync([${JSON.stringify(executable)}, ${JSON.stringify(harness)}, ${JSON.stringify(f.config)}, ${JSON.stringify(data)}], {env:process.env});
    process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exit(r.exitCode);
  `);
  const run = f.run([
    "rex",
    "do",
    scenario.action,
    "--args",
    JSON.stringify(scenario.args ?? { cwd: scenario.root }),
  ]);
  expect(run.code, run.err + run.out).toBe(0);
  return JSON.parse(run.out) as {
    result: { status: string; detail?: string; task_id?: string; task?: unknown };
    names: string[];
    trace: { kind: string; value: unknown }[];
    writes: { block_id: string; data: string; after_picks: number }[];
    opened: string[];
  };
}
