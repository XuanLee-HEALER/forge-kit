import { expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox } from "../helpers/sandbox";
import { fixtureSecret } from "../ledger/memory-fixture";
import { buildHookBundle, compactContext, installedHook } from "./installed-hook-fixture";

const configPath = ".workbench/workbench.yaml";
const session = "fixture-main";

test("T04/T05 installed compact hook prioritizes session and deepest checkout with independent budgets", () => {
  const build = sandbox();
  const s = sandbox(buildHookBundle(build));
  try {
    s.fresh();
    s.privateFile(configPath, stringify({ ...parse(s.read(configPath)), repos: ["outer", "outer/inner"] }));
    const compact = (fields?: Record<string, unknown>) => compactContext(s, fields);
    const ledgerHeader = "[Workbench Active Task Ledgers]";
    const localHeader = "[Workbench Local Rules (AGENTS.local.md)]";
    function memory(fields?: Record<string, unknown>) {
      return compact(fields).split(ledgerHeader)[1] ?? "";
    }
    expect(compact()).toContain("[Workbench Post-Compact Rules]");
    expect(memory()).toBe("");

    function ledger(identity: string, ...args: string[]) {
      s.env.FORGE_SESSION_ID = identity;
      return s.ok([s.forge, "ledger", ...args]);
    }
    function task(id: string, identity: string, title: string, repo?: string) {
      ledger(
        identity,
        "open",
        id,
        "--title",
        title,
        "--endpoint",
        "local",
        "--depth",
        "targeted",
        ...(repo ? ["--repo", repo, "--branch", "feat/" + id] : []),
      );
      ledger(identity, "decide", id, "--key", "fixture-decision", "--summary", "DETAIL-" + id);
    }
    function checkout(repo: string, id: string) {
      s.privateFile(repo + "/tracked/fixture.md", "fixture\n");
      const cwd = join(s.work, repo);
      s.git(cwd, "init", "-b", "main");
      s.git(cwd, "config", "user.name", "Test fixture");
      s.git(cwd, "config", "user.email", "fixture@example.invalid");
      s.git(cwd, "add", "--", "tracked/fixture.md");
      s.git(cwd, "commit", "-m", "Baseline");
      s.git(cwd, "switch", "-c", "feat/" + id);
    }
    checkout("outer", "outer-work");
    checkout("outer/inner", "inner-work");
    task("outer-work", "outer-session", "Outer title", "outer");
    task("inner-work", "inner-session", "Inner title", "outer/inner");
    task("session-work", session, "Session title");
    ledger(
      "done-session",
      "open",
      "done-work",
      "--title",
      "Closed title",
      "--endpoint",
      "investigation",
      "--depth",
      "targeted",
    );
    ledger("done-session", "close", "done-work", "--no-archive");
    const done = JSON.parse(ledger("done-session", "status", "--task", "done-work", "--json"));
    expect(done.task.status).toBe("CLOSED");
    const inner = join(s.work, "outer/inner/tracked");
    const outer = join(s.work, "outer/tracked");
    const withSession = memory({ session_id: session });
    expect(withSession).toContain("DETAIL-session-work");
    expect(withSession).not.toContain("DETAIL-outer-work");
    expect(withSession).toContain("- outer-work (OPEN): Outer title [outer:feat/outer-work]");
    expect(withSession).toContain("- inner-work (OPEN): Inner title [outer/inner:feat/inner-work]");
    expect(memory({ cwd: outer })).toContain("DETAIL-outer-work");
    const withDirectory = memory({ cwd: inner });
    expect(withDirectory).toContain("DETAIL-inner-work");
    expect(withDirectory).not.toContain("DETAIL-outer-work");
    expect(withDirectory).not.toContain("DETAIL-session-work");
    const both = memory({ session_id: session, cwd: inner });
    expect(both.indexOf("DETAIL-session-work")).toBeGreaterThanOrEqual(0);
    expect(both.indexOf("DETAIL-session-work")).toBeLessThan(both.indexOf("DETAIL-inner-work"));
    const same = memory({ session_id: "inner-session", cwd: inner });
    expect(same.match(/DETAIL-inner-work/g)).toHaveLength(1);
    expect(same.match(/^# Task inner-work\b/gm)).toHaveLength(1);
    expect(same).not.toMatch(/^- inner-work \(OPEN\)/m);
    for (const fields of [{}, { session_id: "done-session" }]) {
      const overview = memory(fields);
      expect(overview).toContain("- session-work (OPEN): Session title");
      expect(overview).not.toContain("DETAIL-");
      expect(overview).not.toContain("done-work");
    }
    const startup = installedHook(s, "SessionStart", { source: "startup", cwd: inner });
    expect(startup.hookSpecificOutput.additionalContext).toContain(ledgerHeader);
    expect(startup.hookSpecificOutput.additionalContext).not.toContain("[Workbench Post-Compact Rules]");
    const legacy = installedHook(s, "PostCompact", { trigger: "auto" });
    expect(legacy).toMatchObject({
      systemMessage: expect.stringContaining("[Workbench Post-Compact Rules]"),
    });

    const firstRule = "Synthetic local rules " + fixtureSecret + " ";
    const prefix =
      firstRule + "x".repeat(16_382 - Buffer.byteLength(firstRule.replace(fixtureSecret, "***")));
    s.privateFile("AGENTS.local.md", prefix + "规" + "后一条规则".repeat(100));
    const local =
      compact()
        .split(localHeader + "\n")[1]
        ?.split("\n\n" + ledgerHeader)[0] ?? "";
    expect(local).toStartWith("Synthetic local rules");
    expect(local).not.toContain(fixtureSecret);
    expect(local).not.toContain("\uFFFD");
    expect(local.includes("后一条规则")).toBe(false);
    expect(local).toMatch(/重读|AGENTS\.local\.md|read/i);
    expect(Buffer.byteLength(local)).toBeLessThanOrEqual(16_384);
    rmSync(join(s.work, "AGENTS.local.md"));
    expect(compact()).toContain("[Workbench Post-Compact Rules]");
    expect(compact()).not.toContain(localHeader);

    for (let index = 0; index < 9; index++) {
      task("crowd-" + index, "other-session", "Crowd title");
    }
    const countBounded = memory({ session_id: session, cwd: inner });
    expect(countBounded).toContain("DETAIL-session-work");
    expect(countBounded).toContain("DETAIL-inner-work");
    expect(countBounded.match(/^# Task |^- .* \(OPEN\): /gm)).toHaveLength(8);
    expect(countBounded).toMatch(/省略|omitt|more|remaining/i);

    // Long decision rows exceed the byte budget even with the same number of tasks.
    for (let index = 0; index < 9; index++) {
      ledger(session, "decide", "session-work", "--key", "long-" + index, "--summary", "决".repeat(400));
    }
    const bytesBounded = memory({ session_id: session });
    expect(bytesBounded).toContain("# Task session-work");
    expect(bytesBounded).toMatch(/省略|omitt|shorten|more|remaining/i);
    expect(bytesBounded).not.toContain("\uFFFD");
    expect(Buffer.byteLength(ledgerHeader + bytesBounded)).toBeLessThanOrEqual(4096);
  } finally {
    s.cleanup();
    build.cleanup();
  }
}, 60_000);
