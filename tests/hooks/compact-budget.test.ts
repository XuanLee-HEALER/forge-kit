import { expect, test } from "bun:test";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sandbox, type Sandbox } from "../helpers/sandbox";
import { fixtureSecret } from "../ledger/memory-fixture";
import { buildHookBundle, compactContext, installedHook } from "./installed-hook-fixture";

const localPath = "AGENTS.local.md";
const coreHeader = "[Workbench Post-Compact Rules]";
const memoryHeader = "[Workbench Active Task Ledgers]";
const localHeader = "[Workbench Local Rules (AGENTS.local.md)]";
const startMarker = "<!-- forge:compact-start -->";
const endMarker = "<!-- forge:compact-end -->";
const reread = "按需重读 AGENTS.local.md 全文";
const session = "compact-budget-session";
const task = "compact-budget-task";
const fields = { session_id: session };

function withInstalledHook(run: (s: Sandbox) => void) {
  const build = sandbox();
  try {
    const s = sandbox(buildHookBundle(build));
    try {
      s.fresh();
      s.env.FORGE_SESSION_ID = session;
      run(s);
    } finally {
      s.cleanup();
    }
  } finally {
    build.cleanup();
  }
}

function ledger(s: Sandbox, ...args: string[]) {
  return s.ok([s.forge, "ledger", ...args]);
}

function open(s: Sandbox) {
  ledger(s, "open", task, "--title", "Recover this task", "--endpoint", "local", "--depth", "targeted");
  ledger(
    s,
    "relay",
    task,
    "--summary",
    "Progress sentinel",
    "--next",
    "Run the focused check",
    "--risk",
    "Risk sentinel",
  );
}

function activate(s: Sandbox) {
  const guard = [s.forge, "guard", "break-glass"];
  s.ok([...guard, "prepare", "--reason", "Synthetic outage"]);
  const id = JSON.parse(s.ok([...guard, "status", "--json"])).current.break_glass_id as string;
  installedHook(s, "UserPromptSubmit", { ...fields, prompt: `进入应急模式 ${id}` });
  expect(JSON.parse(s.ok([...guard, "status", "--json"])).current.status).toBe("ACTIVE");
  return id;
}

function split(context: string) {
  return context.split(/\n\n(?=\[Workbench )/);
}

test(
  "C1 installed compact preserves priority sections and enforces the final UTF-8 budget",
  () =>
    withInstalledHook((s) => {
      open(s);
      rmSync(join(s.work, localPath), { force: true });
      const emergencyId = activate(s);
      const fullHighPriority = compactContext(s, fields);
      const coreAt = fullHighPriority.indexOf(coreHeader);
      const memoryAt = fullHighPriority.indexOf(memoryHeader);
      expect(fullHighPriority.indexOf(emergencyId)).toBeGreaterThanOrEqual(0);
      expect(fullHighPriority.indexOf(emergencyId)).toBeLessThan(coreAt);
      expect(coreAt).toBeLessThan(memoryAt);
      for (const term of ["Progress sentinel", "Run the focused check", "Risk sentinel"]) {
        expect(fullHighPriority).toContain(term);
      }
      const ordinary = () => installedHook(s, "SessionStart", { ...fields, source: "startup" });
      const baselineStartup = ordinary();

      const localCapacity =
        4_500 - Buffer.byteLength(fullHighPriority + "\n\n" + localHeader + "\n\n" + reread);
      expect(localCapacity).toBeGreaterThan(60);
      for (const unit of ["规日한", "🚀"]) {
        const marker = "Local prefix ";
        // Leave one byte for the next three- or four-byte character in the final context.
        const prefix = marker + "x".repeat(localCapacity - Buffer.byteLength(marker) - 1);
        const body = prefix + unit.repeat(Math.floor(10_000 / Buffer.byteLength(unit))) + "Tail sentinel";
        expect(Buffer.byteLength(body)).toBeGreaterThan(8_000);
        expect(Buffer.byteLength(body)).toBeLessThan(16_000);
        s.privateFile(localPath, body);
        const compact = compactContext(s, fields);
        expect(compact).toStartWith(fullHighPriority + "\n\n" + localHeader + "\n" + prefix);
        expect(Buffer.byteLength(compact)).toBeLessThanOrEqual(4_500);
        expect(compact).not.toContain(unit);
        expect(compact).not.toContain("Tail sentinel");
        expect(compact).not.toContain("\uFFFD");
        expect(Buffer.from(compact).toString("utf8")).toBe(compact);
        expect(compact).toContain(reread);
        expect(ordinary()).toEqual(baselineStartup);
      }

      s.ok([s.forge, "guard", "break-glass", "exit", emergencyId, "--summary", "Fixture recovered"]);
      for (let index = 0; index < 12; index++) {
        ledger(s, "decide", task, "--key", "expanded-" + index, "--summary", "验".repeat(600));
      }
      s.env.FORGE_SESSION_ID = "unfocused-compact-session";
      ledger(
        s,
        "open",
        "compact-overview",
        "--title",
        "Keep this other active task visible in the overview",
        "--endpoint",
        "local",
        "--depth",
        "targeted",
      );
      s.env.FORGE_SESSION_ID = session;
      const active = activate(s);
      const long = compactContext(s, fields);
      expect(Buffer.byteLength(long)).toBeLessThanOrEqual(4_500);
      expect(long).toContain(active);
      expect(long.slice(long.indexOf(coreHeader), long.indexOf(memoryHeader))).toBe(
        fullHighPriority.slice(coreAt, memoryAt),
      );
      expect(long).toContain(task);
      expect(long).toMatch(/forge ledger memory|ledger memory/);
      expect(long).toContain(localHeader);
      expect(long).toContain(reread);
      expect(long).toContain("[STALE]");
      expect(long).not.toContain("Progress sentinel");
      expect(long).not.toContain("Run the focused check");
      expect(Buffer.byteLength(long) - Buffer.byteLength(fullHighPriority)).toBeGreaterThan(1_000);
    }),
  60_000,
);

test(
  "C2 installed compact selects the first complete local block and skips unsafe files",
  () =>
    withInstalledHook((s) => {
      open(s);
      activate(s);
      rmSync(join(s.work, localPath), { force: true });
      const baseline = compactContext(s, fields);
      s.privateFile(
        localPath,
        [
          "Before sentinel",
          endMarker,
          startMarker,
          "First block " + fixtureSecret,
          endMarker,
          "Between sentinel",
          startMarker,
          "Second block",
          endMarker,
          "After sentinel",
        ].join("\n"),
      );
      const marked = compactContext(s, fields);
      expect(marked.includes(fixtureSecret)).toBe(false);
      expect(marked.slice(baseline.length)).toBe("\n\n" + localHeader + "\nFirst block ***");
      expect(marked).not.toContain(reread);

      for (const markers of [[startMarker], [endMarker, startMarker]]) {
        s.privateFile(localPath, ["Fallback sentinel", ...markers].join("\n"));
        const fallback = compactContext(s, fields);
        expect(fallback).toStartWith(baseline + "\n\n" + localHeader + "\nFallback sentinel");
        expect(fallback).toContain(reread);
      }

      const path = join(s.work, localPath);
      rmSync(path);
      mkdirSync(path);
      expect(compactContext(s, fields)).toBe(baseline);
      rmSync(path, { recursive: true });
      const outside = join(s.root, "outside-rules.md");
      writeFileSync(outside, "Outside sentinel " + fixtureSecret);
      symlinkSync(outside, path);
      const unsafe = compactContext(s, fields);
      expect(unsafe.includes(fixtureSecret)).toBe(false);
      expect(unsafe).toBe(baseline);
    }),
  60_000,
);

test(
  "C3 doctor reports compact thresholds without changing existing health failures",
  () =>
    withInstalledHook((s) => {
      rmSync(join(s.work, localPath), { force: true });
      const core = split(compactContext(s)).find((part) => part.startsWith(coreHeader));
      expect(core).toBeDefined();
      const estimateBase = Buffer.byteLength(core + "\n\n\n\n" + localHeader + "\n") + 1_024;
      const marked = (body: string) => [startMarker, body, endMarker].join("\n");
      const runDoctor = (code = 0, json = true) => {
        const result = s.run([s.forge, "doctor", ".", ...(json ? ["--json"] : [])]);
        expect(result.out.includes(fixtureSecret)).toBe(false);
        expect(result.err.includes(fixtureSecret)).toBe(false);
        expect(result.code, result.out + result.err).toBe(code);
        return result.out;
      };
      function report(code = 0) {
        const parsed = JSON.parse(runDoctor(code));
        expect(parsed.ok).toBe(code === 0);
        return parsed as { issues: { level: string; check: string; message: string }[] };
      }
      const warnings = (result = report()) =>
        result.issues.filter((entry) => entry.check === "compact-budget");
      const initial = report();

      s.privateFile(localPath, marked("x".repeat(4_049 - estimateBase)));
      expect(warnings()).toEqual([]);
      s.privateFile(localPath, marked("x".repeat(4_050 - estimateBase)));
      expect(warnings()).toEqual([
        {
          level: "warn",
          check: "compact-budget",
          message: expect.stringContaining("4050 字节"),
        },
      ]);
      const diagnostic = runDoctor(0, false)
        .split("\n")
        .find((line) => line.includes("AGENTS.local.md"));
      for (const term of ["[WARN]", localPath, "4050", "4500", startMarker, endMarker, "精简"]) {
        expect(diagnostic).toContain(term);
      }

      // Whitespace raises the raw file size without raising the selected text estimate.
      for (const bytes of [2_000, 2_001]) {
        s.privateFile(localPath, "short rule".padEnd(bytes, " "));
        const result = warnings();
        expect(result).toHaveLength(bytes === 2_000 ? 0 : 1);
        if (bytes === 2_001) expect(result[0].message).toContain("2001 字节");
      }

      const body = "Summary " + fixtureSecret;
      s.privateFile(localPath, body + "x ".repeat(4_000));
      expect(warnings()).toHaveLength(1);
      s.privateFile(localPath, marked(body) + "\n" + "x ".repeat(4_000));
      expect(report()).toEqual(initial);
      const outside = join(s.root, "external-rules");
      writeFileSync(outside, body + "x ".repeat(4_000));
      rmSync(join(s.work, localPath));
      symlinkSync(outside, join(s.work, localPath));
      expect(report()).toEqual(initial);

      const agents = join(s.work, "AGENTS.md");
      renameSync(agents, agents + ".saved");
      const failing = report(1);
      expect(failing.issues).toContainEqual(expect.objectContaining({ check: "agents-md", level: "error" }));
      rmSync(join(s.work, localPath));
      s.privateFile(localPath, "x".repeat(8_000));
      const withWarning = report(1);
      expect(warnings(withWarning)).toHaveLength(1);
      expect(withWarning.issues.filter((entry) => entry.check !== "compact-budget")).toEqual(failing.issues);
    }),
  60_000,
);
