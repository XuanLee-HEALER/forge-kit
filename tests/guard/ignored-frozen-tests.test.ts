import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { expect, test } from "bun:test";
import { chmodSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

test("L1–L3 installed freeze and Guard honor Git ignores and original test coverage", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    s.ok([candidate, "init", s.work]);
    s.ok([candidate, "sync", s.work]);
    const app = join(s.work, "app");
    const primary = join(s.root, "primary");
    s.ok(["git", "init", "-b", "main", primary]);
    const primaryGit = (...args: string[]) => s.git(primary, ...args).trim();
    const git = (...args: string[]) => s.git(app, ...args).trim();
    primaryGit("config", "user.name", "Fixture");
    primaryGit("config", "user.email", "fixture@example.invalid");
    primaryGit("commit", "--allow-empty", "-m", "Fixture root");
    primaryGit("worktree", "add", "-b", "testing", app);
    const put = (path: string, body = "fixture\n") => s.privateFile("app/" + path, body);
    const baseline = "tests/baseline.test.ts";
    const trackedIgnored = "tests/tracked.test.ts";
    const untracked = "tests/untracked.test.ts";
    const nestedIgnored = "tests/generated.test.ts";
    const infoIgnored = "tests/info.test.ts";
    const globalIgnored = "tests/global.test.ts";
    const literal = "tests/literal.test.ts";
    const added = "tests/new.test.ts";
    const unscanned = "tests/node_modules/not-scanned.test.ts";
    const nestedRules = "generated.test.ts\ntracked.test.ts\nliteral.test.ts\n";
    put("tests/.gitignore", nestedRules);
    const infoExclude = git("rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
    writeFileSync(infoExclude, "/tests/info.test.ts\n");
    const globals = join(s.root, "global-excludes");
    writeFileSync(globals, "/tests/global.test.ts\n");
    git("config", "--global", "core.excludesFile", globals);
    for (const path of [
      baseline,
      trackedIgnored,
      untracked,
      nestedIgnored,
      infoIgnored,
      globalIgnored,
      literal,
      unscanned,
    ])
      put(path);
    git("add", "--", baseline);
    git("add", "--force", "--", trackedIgnored);
    git("commit", "-m", "Tracked tests", "--", baseline, trackedIgnored);
    expect(
      git("check-ignore", "--", nestedIgnored, infoIgnored, globalIgnored, literal).split("\n").sort(),
    ).toEqual([nestedIgnored, infoIgnored, globalIgnored, literal].sort());
    const config = ".workbench/workbench.yaml";
    s.privateFile(config, stringify({ ...parse(s.read(config)), repos: ["app"] }));

    const id = "ignored-tests";
    const run = (...args: string[]) => s.run([s.forge, "ledger", ...args]);
    const ledger = (...args: string[]) => JSON.parse(s.ok([s.forge, "ledger", ...args]));
    ledger(
      "open",
      "--id",
      id,
      "--title",
      "Ignored tests",
      "--repo",
      "app",
      "--branch",
      "testing",
      "--worktree",
      app,
      "--endpoint",
      "local",
      "--depth",
      "full",
    );
    for (const file of ["ssot.md", "tech-spec.md", "test-spec.md"]) {
      s.privateFile(`.workbench/specs/${id}/${file}`, "Fixture\n\n## Assumptions & Missing Inputs\n- NONE\n");
    }
    const status = () => ledger("spec-status", id);
    const events = () => ledger("status", "--task", id, "--json").events;
    confirmFixtureSpec(s.work, id);
    const freeze = () => run("freeze", id, "--lock-tests", "tests/**/*.test.ts", "--lock-tests", literal);
    const ready = () => JSON.parse(run("readiness", id, "--json").out);
    const guard = (command: string) => {
      const result = Bun.spawnSync([s.forge, "guard"], {
        cwd: app,
        env: s.env,
        stdin: Buffer.from(
          JSON.stringify({
            hook_event_name: "PreToolUse",
            cwd: app,
            session_id: "fixture",
            tool_name: "Bash",
            tool_input: { command },
          }),
        ),
      });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      const output = result.stdout.toString().trim();
      return output ? JSON.parse(output).hookSpecificOutput : undefined;
    };
    const allowed = (command: string) => {
      expect(guard(command), command).toBeUndefined();
      s.ok(["bash", "-c", command], app);
    };
    const refused = (command: string) =>
      expect(guard(command), command).toMatchObject({ permissionDecision: "deny" });

    // Leave all repository discovery intact and fail just the standard ignore query.
    const initialEvents = events();
    const gitBinary = s.ok(["sh", "-c", "command -v git"]).trim();
    const gitStub = join(s.bin, "git");
    writeFileSync(
      gitStub,
      '#!/bin/sh\nfor arg do\n  [ "$arg" = check-ignore ] && exit 2\ndone\nexec ' +
        JSON.stringify(gitBinary) +
        ' "$@"\n',
    );
    chmodSync(gitStub, 0o755);
    const failed = freeze();
    unlinkSync(gitStub);
    expect(failed.code).not.toBe(0);
    expect(failed.err).toMatch(/ignored tests/i);
    expect(events()).toEqual(initialEvents);
    expect(status().locked_test_files).toEqual({});

    const frozen = freeze();
    expect(frozen.code, frozen.err).toBe(0);
    const locked = status().locked_test_files;
    expect(Object.keys(locked).sort()).toEqual(
      [baseline, trackedIgnored, untracked, literal].map((path) => "app/" + path).sort(),
    );
    for (const generated of [nestedIgnored, infoIgnored, globalIgnored]) {
      allowed(`rm ${generated}`);
      expect(status().drifted_locked_tests).toEqual([]);
      allowed(`printf rebuilt > ${generated}`);
      expect(readFileSync(join(app, generated), "utf8")).toBe("rebuilt");
      expect(status().drifted_locked_tests).toEqual([]);
    }
    refused(`printf altered > ${literal}`);
    put(literal, "tampered\n");
    expect(status().drifted_locked_tests).toContain("app/" + literal);
    put(literal);

    put("tests/.gitignore", nestedRules + "untracked.test.ts\n");
    expect(status().locked_test_files).toEqual(locked);
    refused(`printf altered > ${untracked}`);
    put(untracked, "tampered\n");
    expect(ready().missing).toContainEqual(expect.stringContaining(untracked));
    put(untracked);

    for (const value of ["first", "second"]) {
      allowed(`printf ${value} > ${added}`);
      expect(status().drifted_locked_tests).toEqual([]);
    }
    git("add", "--", added);
    git("commit", "-m", "Additional test", "--", added);
    const refrozen = freeze();
    expect(refrozen.code, refrozen.err).toBe(0);
    refused(`printf altered > ${added}`);
    put(added, "tampered\n");
    expect(status().drifted_locked_tests).toContain("app/" + added);
    expect(ready().missing).toContainEqual(expect.stringContaining(added));
    put(added, "second");

    put("tests/.gitignore", "tracked.test.ts\nliteral.test.ts\nuntracked.test.ts\n");
    refused(`printf altered > ${nestedIgnored}`);
    expect(status().drifted_locked_tests).toEqual(["app/" + nestedIgnored]);
    expect(freeze().code).not.toBe(0);
    expect(status().locked_test_files["app/" + nestedIgnored]).toBeUndefined();
    put("tests/.gitignore", nestedRules + "untracked.test.ts\n");

    refused(`printf altered > ${unscanned}`);
    git("add", "--", unscanned);
    git("commit", "-m", "Expose previously unscanned test", "--", unscanned);
    refused(`printf altered > ${unscanned}`);
    expect(status().drifted_locked_tests).toEqual(["app/" + unscanned]);
    expect(freeze().code).not.toBe(0);
    expect(status().locked_test_files["app/" + unscanned]).toBeUndefined();
  } finally {
    s.cleanup();
  }
}, 30_000);
