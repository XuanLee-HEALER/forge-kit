import { expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { snapshot } from "../helpers/ledger-snapshot";
import { memoryFixture } from "../ledger/memory-fixture";
import { candidateCli, childSession, parentSession, withParentFixture } from "../ledger/parent-fixture";

test(
  "H03 replaying a commit hook after the Git tip advances preserves ledger evidence and caches",
  () =>
    withParentFixture((f) => {
      const parent = "replay-parent";
      const child = "replay-child";
      const memory = memoryFixture(f);
      const app = f.repo("app");
      const branch = "feature/hook-replay";
      app.git("switch", "-c", branch);
      f.open(parentSession, parent);
      f.open(childSession, child, "local", "--parent", parent);
      f.ledger(
        childSession,
        "attach",
        child,
        "--repo",
        app.name,
        "--branch",
        branch,
        "--base",
        app.base,
        "--head",
        app.base,
      );

      const post = (id: string, message: string) => {
        const result = Bun.spawnSync([process.execPath, candidateCli, "ledger-hook"], {
          cwd: app.dir,
          env: f.s.env,
          stdin: Buffer.from(
            JSON.stringify({
              cwd: app.dir,
              hook_event_name: "PostToolUse",
              session_id: childSession,
              tool_name: "Bash",
              tool_use_id: id,
              tool_input: { command: `git commit -m ${message} -- ${message}.txt` },
              tool_response: { exit_code: 0 },
            }),
          ),
          timeout: 12_000,
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        expect(result.stdout.toString()).toBe("");
      };

      const firstMessage = "first-captured-commit";
      const initial = f.status(child);
      const first = app.commit(branch, firstMessage);
      post("first-delivery", firstMessage);
      const recorded = f.status(child);
      expect(recorded.events.slice(initial.events.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: first },
      ]);
      expect(recorded.repos).toMatchObject([{ head_sha: first }]);
      expect(memory.currentCache(child).repos).toMatchObject([{ head_sha: first }]);
      memory.currentCache(parent);

      const secondMessage = "second-captured-commit";
      const second = app.commit(branch, secondMessage);
      expect(second).not.toBe(first);
      expect(app.git("rev-parse", "HEAD")).toBe(second);
      // A marker makes even a publication with identical projected content observable.
      f.s.privateFile(memory.memoryPath(parent), "parent cache marker");
      f.s.privateFile(memory.memoryPath(child), "child cache marker");
      const beforeReplay = snapshot(f.s.work);

      post("first-delivery", firstMessage);

      expect(f.status(child).events).toEqual(recorded.events);
      expect(f.status(child).repos).toMatchObject([{ head_sha: first }]);
      expect(snapshot(f.s.work)).toEqual(beforeReplay);
      expect(memory.cache(parent).toString()).toBe("parent cache marker");
      expect(memory.cache(child).toString()).toBe("child cache marker");

      post("second-delivery", secondMessage);
      expect(f.status(child).events.slice(recorded.events.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: second },
      ]);
      expect(memory.currentCache(child).repos).toMatchObject([{ head_sha: second }]);
      memory.currentCache(parent);

      // A new hook after a local branch rewrite still describes its actual commit.
      app.git("switch", "--detach", second);
      app.git("branch", "-f", branch, first);
      app.git("switch", branch);
      const newer = f.status(child);
      post("delayed-first-commit", firstMessage);
      const delayed = f.status(child);
      expect(delayed.events.slice(newer.events.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: first, prev_hash: newer.task.tip_hash },
      ]);
      expect(delayed.repos).toMatchObject([{ head_sha: second }]);
      expect(memory.currentCache(child).repos).toMatchObject([{ head_sha: second }]);

      app.git("switch", "--detach", first);
      app.git("branch", "-f", branch, second);
      const thirdMessage = "commit-with-unavailable-ancestry";
      const third = app.commit(branch, thirdMessage);
      const marker = join(f.s.root, "failed-ancestry-check");
      const realGit = Bun.which("git", { PATH: f.s.env.PATH });
      expect(realGit).toBeTruthy();
      f.s.env.FORGE_FIXTURE_REAL_GIT = realGit!;
      f.s.env.FORGE_FIXTURE_ANCESTRY_MARKER = marker;
      writeFileSync(
        join(f.s.bin, "git"),
        `#!/bin/sh
for arg do
  if [ "$arg" = "--is-ancestor" ]; then
    : > "$FORGE_FIXTURE_ANCESTRY_MARKER"
    exit 73
  fi
done
exec "$FORGE_FIXTURE_REAL_GIT" "$@"
`,
        { mode: 0o755 },
      );
      post("unverifiable-commit", thirdMessage);
      expect(existsSync(marker)).toBe(true);
      expect(f.status(child).events.slice(delayed.events.length)).toMatchObject([
        { event_type: "COMMIT_RECORDED", sha: third },
      ]);
      expect(memory.currentCache(child).repos).toMatchObject([{ head_sha: second }]);
    }),
  50_000,
);
