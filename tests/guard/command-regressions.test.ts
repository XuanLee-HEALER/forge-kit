import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { commandSummary } from "../helpers/redaction-fixture";
import { success, withLifecycle } from "../helpers/lifecycle-fixture";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const bundle = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

function guardDecision(s: Sandbox, cwd: string, command: string) {
  const result = Bun.spawnSync([s.forge, "guard"], {
    cwd,
    env: s.env,
    timeout: 12_000,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd,
        session_id: "fixture-main",
        tool_name: "Bash",
        tool_input: { command },
      }),
    ),
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const output = result.stdout.toString().trim();
  return output ? JSON.parse(output).hookSpecificOutput : undefined;
}

test(
  "G02 records a static commit after a successful read-only diff with a path glob",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const guide = "docs/guide.md";
      const guidePath = "service/" + guide;
      f.s.privateFile(guidePath, "baseline\n");
      repo.git("add", "--", guide);
      repo.git("commit", "-m", "Track the fixture guide", "--", guide);
      const initial = repo.head();
      const task = f.open(repo, "commit-glob");
      function runAndObserve(command: string, toolUseId: string, environment: string[] = []) {
        const actual = f.s.run(["env", ...environment, "bash", "-c", command], repo.dir);
        const replies = f.s.hook("PostToolUse", {
          cwd: repo.dir,
          session_id: "fixture-main",
          tool_use_id: toolUseId,
          tool_name: "Bash",
          tool_input: { command },
          tool_response: { exit_code: actual.code, output: actual.out + actual.err },
        });
        for (const reply of replies) expect(reply.code, reply.text).toBe(0);
        return actual;
      }
      const commits = () => task.events().filter((event) => event.event_type === "COMMIT_RECORDED");
      f.s.privateFile(guidePath, "fixture glob reviewed\n");
      const result = runAndObserve(
        "git diff -- docs/*.md && git commit -m fixture -- docs/guide.md",
        "glob-commit",
      );
      expect(result.code, result.out + result.err).toBe(0);
      expect(result.out).toContain("+fixture glob reviewed");
      const head = repo.head();
      expect(head).not.toBe(initial);
      expect(commits()).toHaveLength(1);
      expect(commits()[0]).toMatchObject({ repo: repo.name, sha: head });
      expect(task.status().repos[0]).toMatchObject({ repo: repo.name, branch: repo.branch, head_sha: head });

      f.s.privateFile(guidePath, "fixture dynamic commit\n");
      const dynamic = runAndObserve(
        'git diff -- docs/*.md && git commit -m dynamic -- "$FIXTURE_PATH"',
        "dynamic-commit",
        ["FIXTURE_PATH=" + guide],
      );
      expect(dynamic.code, dynamic.out + dynamic.err).toBe(0);
      expect(repo.head()).not.toBe(head);
      expect(commits()).toHaveLength(1);
      expect(task.status().repos[0].head_sha).toBe(head);
    }),
  30_000,
);

test(
  "Q04 cmdfmt surfaces an uncertain service connection when Guard denies it",
  () =>
    withLifecycle(candidate, ({ s }) => {
      const host = "review-db.invalid";
      const path = ".workbench/workbench.yaml";
      const config = parse(s.read(path));
      s.privateFile(path, stringify({ ...config, guard: { ...config.guard, prod_db_hosts: [host] } }));
      function inspect(command: string) {
        const decision = guardDecision(s, s.work, command);
        const summary = JSON.parse(commandSummary(s, command));
        expect(typeof summary.action).toBe("string");
        return { decision, summary: summary.env + " " + summary.action };
      }
      const uncertainty =
        /uncertain|unknown|unresolved|needs verification|approv|无法确定|不确定|待核验|批准/i;
      const named = inspect('PGSERVICE=fixture psql -c "SELECT 1"');
      expect(named.decision?.permissionDecision).toBe("deny");
      expect(named.decision.permissionDecisionReason).toMatch(uncertainty);
      expect(named.summary).toMatch(uncertainty);

      const direct = inspect(`psql -h ${host} -c "SELECT 1"`);
      expect(direct.decision).toBeUndefined();
      expect(direct.summary).toMatch(/\bread\b|只读/i);
      expect(direct.summary).not.toMatch(uncertainty);
    }),
  30_000,
);

test(
  "G04 an approved production tag push cannot follow a change to its source binding",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const tag = "release-v1.2.3";
      const ref = "refs/tags/" + tag;
      const sha = repo.head();
      repo.git("tag", tag, sha);
      // These push commands exist only as Guard input. The fixture's bare remote remains unchanged.
      const push = "git push origin " + ref;
      expect(guardDecision(f.s, repo.dir, push)?.permissionDecision).toBe("deny");
      const book = f.ledger(
        "runbook",
        "create",
        "--title",
        "Fixture tag",
        "--tag",
        repo.name + ":" + tag + ":" + sha,
      );
      f.approve(book.runbook_id);
      expect(f.ledger("runbook", "show", book.runbook_id)).toMatchObject({
        status: "APPROVED",
        actions: { tags: [{ repo: repo.name, tag, sha }] },
      });

      expect(guardDecision(f.s, repo.dir, push)).toBeUndefined();
      const changedSource = `git update-ref ${ref} ${repo.base} && ${push}`;
      expect(guardDecision(f.s, repo.dir, changedSource)).toMatchObject({
        permissionDecision: "deny",
        permissionDecisionReason: expect.stringMatching(/生产标签|production tag|approv/i),
      });
      expect(repo.git("rev-parse", ref)).toBe(sha);
      expect(f.s.git(f.bare, "tag", "--list").trim()).toBe("");
    }),
  30_000,
);

test(
  "V03 project CLI names remain valid and interpreter options cannot hide the Forge entrypoint",
  () =>
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const startup = join(f.s.root, "interpreter-started");
      f.s.privateFile(
        "service/probe.ts",
        `await Bun.write(${JSON.stringify(startup)}, "preload fixture");\n`,
      );
      f.s.privateFile("service/dist/cli.js", "console.log('fixture project CLI: ' + process.argv[2]);\n");
      repo.git("add", "--", "probe.ts", "dist/cli.js");
      repo.git("commit", "-m", "Track unrelated CLI fixture", "--", "probe.ts", "dist/cli.js");
      const task = f.open(repo, "interpreter-identity");
      const options = ["--no-install", "--preload", "./probe.ts"];
      const verify = (entrypoint: string, subcommand: string, flags: string[] = []) =>
        f.call(
          "verify",
          "--task",
          task.id,
          "--repo",
          repo.name,
          "--kind",
          "test",
          "--",
          "bun",
          ...flags,
          entrypoint,
          subcommand,
        );
      for (const flags of [[], options]) {
        const normal = success(verify("./dist/cli.js", "verify", flags));
        expect(normal.ok).toBe(true);
        expect(normal.results[0].output_excerpt).toContain("fixture project CLI: verify");
      }
      expect(readFileSync(startup, "utf8")).toBe("preload fixture");
      unlinkSync(startup);

      const forgeBundle = join(f.s.work, ".workbench/bin/cli.js");
      expect(existsSync(forgeBundle)).toBe(true);
      for (const subcommand of ["verify", "ship"]) {
        const denied = verify(forgeBundle, subcommand, options);
        expect(denied.code, denied.out + denied.err).not.toBe(0);
        expect(denied.out + denied.err).toMatch(/recursive|executable verification runner|递归/i);
        expect(existsSync(startup)).toBe(false);
      }
      expect(task.evidence().filter((event) => event.receipt.status === "pass")).toHaveLength(2);
    }),
  30_000,
);
