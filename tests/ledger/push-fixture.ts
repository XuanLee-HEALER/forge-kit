import { expect } from "bun:test";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type { EventRecord, TaskRepoRecord } from "../../src/ledger/base/types";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { reviewSession } from "../helpers/review-session";

export const repo = "app";
export const branch = "feature/candidate";
export const task = "push-fixture";
export const ref = (name: string) => "refs/heads/" + name;
export const binding = ["--repo", repo, "--branch", branch];

interface Options {
  main?: string;
  rollout?: boolean;
  packaged?: boolean;
}

/** Run the same public command assertions against a private workbench and a real file remote. */
export function withPushFixture(run: (f: ReturnType<typeof pushFixture>) => void, options?: Options) {
  const s = sandbox();
  try {
    run(pushFixture(s, options));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

export const sourceCLI = ["bun", join(kit, "src/bin/cli.ts")];

function cliFor(s: Sandbox, packaged: boolean) {
  if (!packaged) {
    expect(existsSync(join(s.work, "dist/cli.js"))).toBe(false);
    return sourceCLI;
  }
  const release = dirname(dirname(releaseCLI(s)));
  const dist = join(release, "dist");
  expect(readdirSync(dist).sort()).toEqual([".docs-output.json", "cli.js", "docs", "ui", "ui-server.js"]);
  expect(lstatSync(join(dist, "cli.js")).isFile()).toBe(true);
  expect(readdirSync(release).sort()).toEqual([
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
    "bin",
    "core",
    "dist",
    "kit.toml",
    "package.json",
    "templates",
  ]);
  const probe = s.privateFile(
    "build-probe.ts",
    `import { writeFileSync } from "node:fs";
     Bun.build = () => {
       writeFileSync(${JSON.stringify(join(s.work, "unexpected-runtime-build"))}, "");
       throw new Error("Unexpected runtime build");
     };\n`,
  );
  return ["bun", "--preload", probe, join(dist, "cli.js")];
}

function pushFixture(s: Sandbox, { main = "main", rollout = false, packaged = false }: Options = {}) {
  const cli = cliFor(s, packaged);
  const config = {
    name: "Push fixture",
    repos: [repo],
    ledger: { enabled: true },
    extensions: {
      delivery: { endpoint: "push", stages: rollout ? ["ship", "rollout"] : ["ship"] },
      verification: { environment: "isolated", stages: ["check"], required_evidence: ["staging"] },
      review: { required_roles: { targeted: ["quality"] } },
      stages: {
        check: { action: "check" },
        ...(rollout ? { rollout: { action: "deploy", observe: "observe" } } : {}),
      },
      actions: {
        check: { purpose: "verify", cwd: ".", argv: ["bun", "check.ts"], inputs: ["check.ts"] },
        ...(rollout
          ? {
              deploy: {
                purpose: "deliver",
                cwd: ".",
                argv: ["bun", "rollout.ts", "apply"],
                inputs: ["rollout.ts"],
              },
              observe: {
                purpose: "observe",
                cwd: ".",
                argv: ["bun", "rollout.ts", "observe"],
                inputs: ["rollout.ts"],
              },
            }
          : {}),
      },
    },
  };
  s.privateFile(".workbench/workbench.yaml", stringify(config));
  for (const name of ["models.toml", "ship-policy.yaml"])
    s.privateFile(".workbench/" + name, readFileSync(join(kit, "templates", name), "utf8"));
  if (rollout) s.privateFile("rollout.ts", "throw new Error('Only a fixture receipt is used');\n");
  const dir = join(s.work, repo);
  const bare = join(s.root, "origin.git");
  const git = (...args: string[]) => s.git(dir, ...args).trim();
  const remote = (...args: string[]) => s.git(bare, ...args).trim();
  mkdirSync(dir);
  git("init", "-b", main);
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  s.privateFile("app/check.ts", 'console.log("fixture verification executed");\n');
  git("add", "--", "check.ts");
  git("commit", "-m", "Base");
  const base = git("rev-parse", "HEAD");
  s.git(s.root, "init", "--bare", "-b", main, bare);
  git("remote", "add", "origin", bare);
  git("push", "origin", main);
  git("switch", "-c", branch);
  const advance = (message = "Advance candidate") => {
    s.privateFile("app/product.txt", message + "\n");
    git("add", "--", "product.txt");
    git("commit", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const call = (...args: string[]) => s.run([...cli, "ledger", ...args]);
  const ledger = (...args: string[]) => success(call(...args));
  function open(head = base, id = task) {
    ledger(
      "open",
      "--id",
      id,
      "--title",
      "Push fixture",
      "--endpoint",
      "push",
      "--depth",
      "targeted",
      ...binding,
      "--worktree",
      dir,
      "--base",
      base,
      "--head",
      head,
    );
  }
  function status(id = task) {
    return ledger("status", "--task", id, "--json") as {
      task: { status: string };
      repos: TaskRepoRecord[];
      events: EventRecord[];
    };
  }
  const sync = (...options: string[]) => call("push-sync", task, "--repo", repo, ...options);
  function checkChain() {
    expect(ledger("verify", "--task", task, "--json")).toMatchObject({ ok: true });
  }
  function refs() {
    const args = ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"];
    return {
      local: git(...args),
      localHead: git("symbolic-ref", "HEAD"),
      localHeadOid: git("rev-parse", "HEAD"),
      remote: remote(...args),
      remoteHead: remote("symbolic-ref", "HEAD"),
      remoteHeadOid: remote("rev-parse", "HEAD"),
    };
  }
  function frozen() {
    s.privateFile(
      `.workbench/specs/${task}/scope.md`,
      "Verify and review the fixture candidate.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    ledger("freeze", task, "--lock-tests", "check.ts");
  }
  function gates(head: string, staging = true) {
    expect(git("rev-parse", "HEAD")).toBe(head);
    const report = s.privateFile(
      `.workbench/runs/${task}/review-${head}.md`,
      "Reviewed fixture candidate.\n",
    );
    ledger(
      "review-record",
      task,
      ...binding,
      "--base",
      base,
      "--head",
      head,
      "--role",
      "quality",
      "--status",
      "pass",
      "--summary",
      "Reviewed fixture",
      "--report",
      report,
      "--session-id",
      reviewSession("fixture-reviewer"),
    );
    expect(success(s.run([...cli, "verify", "--task", task, "--repo", repo, "--mode", "all"]))).toMatchObject(
      {
        ok: true,
        head,
        results: [{ stage: "check", exit_code: 0 }],
      },
    );
    if (staging)
      ledger(
        "record",
        task,
        ...binding,
        "--sha",
        head,
        "--kind",
        "staging",
        "--status",
        "pass",
        "--summary",
        "Observed fixture staging",
      );
  }
  const readiness = () => call("readiness", task, "--repo", repo, "--json");
  const close = () => call("close", task, "--no-archive");
  function rejectClose(diagnostic: RegExp) {
    const before = status();
    refusal(close(), diagnostic);
    expect(status()).toEqual(before);
    expect(before.task.status).toBe("OPEN");
  }
  function closeAndVerify() {
    expect(success(close())).toMatchObject({ task: { status: "CLOSED" } });
    const closed = status();
    expect(closed.task.status).toBe("CLOSED");
    const event = closed.events.findLast((event) => event.event_type === "TASK_CLOSED");
    expect(event).toBeDefined();
    expect(JSON.parse(event!.payload_json)).not.toHaveProperty("force_incomplete");
    checkChain();
    expect(existsSync(join(s.work, "unexpected-runtime-build"))).toBe(false);
  }
  return {
    s,
    dir,
    bare,
    git,
    remote,
    base,
    advance,
    call,
    ledger,
    open,
    status,
    sync,
    refs,
    frozen,
    gates,
    readiness,
    closeAndVerify,
    rejectClose,
    checkChain,
  };
}

/** Trace CLI Git calls, optionally mutating one ref after a real remote query returns. */
export function traceGit(s: Sandbox) {
  const log = join(s.root, "git-calls");
  const injected = join(s.root, "git-injection");
  const actualGit = Bun.which("git", { PATH: s.env.PATH });
  if (!actualGit) throw new Error("Missing fixture Git executable");
  s.env.FORGE_FIXTURE_GIT = actualGit;
  s.env.FORGE_FIXTURE_GIT_LOG = log;
  s.env.FORGE_FIXTURE_GIT_INJECTED = injected;
  writeFileSync(
    join(s.bin, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FORGE_FIXTURE_GIT_LOG"
for arg do
  if [ "$arg" != ls-remote ]; then continue; fi
  if [ "$FORGE_FIXTURE_GIT_UNAVAILABLE" = yes ]; then
    printf '%s\\n' 'fixture remote unavailable' >&2
    exit 128
  fi
  "$FORGE_FIXTURE_GIT" "$@"
  status=$?
  if [ "$status" = 0 ] && [ -n "$FORGE_FIXTURE_GIT_ADVANCE_TO" ] && [ ! -e "$FORGE_FIXTURE_GIT_INJECTED" ]; then
    "$FORGE_FIXTURE_GIT" -C "$FORGE_FIXTURE_GIT_DIR" update-ref "$FORGE_FIXTURE_GIT_REF" "$FORGE_FIXTURE_GIT_ADVANCE_TO" || exit $?
    touch "$FORGE_FIXTURE_GIT_INJECTED"
  fi
  exit "$status"
done
exec "$FORGE_FIXTURE_GIT" "$@"
`,
    { mode: 0o755 },
  );
  return {
    injected,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    clear: () => writeFileSync(log, ""),
  };
}
