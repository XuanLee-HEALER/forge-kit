import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { expect } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import type { EventRecord, TaskRepoRecord, TaskSpecState } from "../../src/ledger/base/types";
import { snapshot } from "../helpers/ledger-snapshot";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { reviewSession } from "../helpers/review-session";

export const parent = "parent-release";
export const child = "child-adjustment";
export const parentSession = "fixture-parent-session";
export const childSession = "fixture-child-session";
const parentBranch = "feature/release";
const childBranch = "fix/fat-adjustment";
const source = join(kit, "src/bin/cli.ts");

export interface AbsorbResult {
  parent_id: string;
  child_id: string;
  repos: string[];
  results: {
    repo: string;
    branch: string;
    old_head: string | null;
    new_head: string;
    child_branch: string;
    child_base: string;
    child_head: string;
    base_sha: string;
    is_new: boolean;
    review: {
      role: string;
      intervals: { base: string; head: string; parents?: string[] }[];
      gaps: { base: string; head: string; parents?: string[] }[];
    }[];
    review_sources: {
      seq: number;
      entry_hash: string;
      role: string;
      base: string;
      head: string;
      report_sha256: string;
    }[];
    verification: { inherited: boolean; reason?: string; source?: { seq: number; entry_hash: string } };
    gaps: string[];
    next_steps: string[];
  }[];
  close_seq: number;
  close_hash: string;
  freeze_seq: number;
  reason?: string;
  reused: boolean;
}

interface Status {
  task: {
    status: string;
    children: {
      task_id: string;
      status: string;
      absorbed: string[];
      discarded: string[];
      pending: string[];
    }[];
  };
  repos: TaskRepoRecord[];
  events: EventRecord[];
  spec: TaskSpecState;
}

type Readiness = { ready: boolean; missing: string[]; bindings: unknown[]; freeze_seq: number };
type RepoName = "app" | "stable" | "docs" | "new-service";

export async function withAbsorbFixture(run: (f: ReturnType<typeof absorbFixture>) => void | Promise<void>) {
  const s = sandbox();
  try {
    await run(absorbFixture(s));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function absorbFixture(s: Sandbox) {
  const config = {
    name: "Absorb fixture",
    repos: ["app", "stable", "docs", "new-service"],
    ledger: { enabled: true },
    extensions: {
      delivery: { endpoint: "push", stages: ["ship"] },
      verification: { environment: "isolated", stages: ["check"] },
      review: {
        required_roles: { targeted: ["quality"], full: ["quality", "business"] },
        role_triggers: [] as { role: string; globs: string[]; repos?: string[] }[],
      },
      stages: { check: { action: "check" }, alternate: { action: "alternate" } },
      actions: {
        check: { purpose: "verify", cwd: ".", argv: ["bun", "check.ts"], inputs: ["check.ts"] },
        alternate: {
          purpose: "verify",
          cwd: ".",
          argv: ["bun", "check.ts", "alternate"],
          inputs: ["check.ts"],
        },
      },
    },
  };
  const configure = () => s.privateFile(".workbench/workbench.yaml", stringify(config));
  configure();
  for (const name of ["models.toml", "ship-policy.yaml"])
    s.privateFile(".workbench/" + name, readFileSync(join(kit, "templates", name), "utf8"));

  function args(session: string, command: string[]) {
    return { argv: [process.execPath, source, ...command], env: { ...s.env, FORGE_SESSION_ID: session } };
  }
  function call(session: string, ...command: string[]) {
    const { argv, env } = args(session, command);
    const p = Bun.spawnSync(argv, { cwd: s.work, env, timeout: 60_000 });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  }
  function ledger(session: string, ...command: string[]) {
    return success(call(session, "ledger", ...command));
  }
  function task(session: string, id: string, ...options: string[]) {
    return ledger(
      session,
      "open",
      "--id",
      id,
      "--title",
      id,
      "--endpoint",
      "local",
      "--depth",
      "targeted",
      ...options,
    );
  }
  function repo(name: RepoName) {
    const dir = join(s.work, name);
    const bare = join(s.root, `${name}.git`);
    const childDir = join(s.work, `${name}-short`);
    const git = (...argv: string[]) => s.git(dir, ...argv).trim();
    const short = (...argv: string[]) => s.git(childDir, ...argv).trim();
    mkdirSync(dir);
    git("init", "-b", "main");
    git("config", "user.name", "Absorb Fixture");
    git("config", "user.email", "fixture@example.invalid");
    function commit(checkout: string, file: string, contents: string) {
      const path = join(checkout, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents + "\n");
      s.git(checkout, "add", "--", file);
      s.git(checkout, "commit", "-m", `Change ${file}: ${contents}`, "--", file);
      return s.git(checkout, "rev-parse", "HEAD").trim();
    }
    writeFileSync(join(dir, "shared.txt"), "initial\n");
    writeFileSync(join(dir, "check.ts"), 'console.log("absorb fixture verification executed");\n');
    git("add", "--", "shared.txt", "check.ts");
    git("commit", "-m", "Original baseline");
    const base = git("rev-parse", "HEAD");
    s.git(s.root, "init", "--bare", "-b", "main", bare);
    git("remote", "add", "origin", bare);
    git("push", "origin", "main");
    function startParent() {
      git("switch", "-c", parentBranch);
      return commit(dir, "parent.txt", "reviewed parent progress");
    }
    function startChild(childBase = base) {
      git("worktree", "add", "-b", childBranch, childDir, childBase);
    }
    return {
      name,
      dir,
      childDir,
      bare,
      base,
      git,
      short,
      startParent,
      startChild,
      parentCommit: (file: string, contents: string) => commit(dir, file, contents),
      childCommit: (file: string, contents: string) => commit(childDir, file, contents),
      head: () => git("rev-parse", "HEAD"),
      childHead: () => short("rev-parse", "HEAD"),
      tree: (head: string) => git("rev-parse", `${head}^{tree}`),
      ancestor: (from: string, to: string) =>
        s.run(["git", "-C", dir, "merge-base", "--is-ancestor", from, to]).code === 0,
      merge: (mode = "--ff-only") => git("merge", mode, "-m", "Absorb short branch", childBranch),
      bind: (side: "parent" | "child") => [
        "--repo",
        name,
        "--branch",
        side === "parent" ? parentBranch : childBranch,
      ],
      branch: (side: "parent" | "child") => (side === "parent" ? parentBranch : childBranch),
      gitState() {
        const refs = ["for-each-ref", "--format=%(refname) %(objectname) %(symref)"];
        return {
          local: git(...refs),
          remote: s.git(bare, ...refs),
          mainHead: git("symbolic-ref", "HEAD"),
          mainSha: git("rev-parse", "HEAD"),
          mainWorktree: git("status", "--porcelain=v1", "--untracked-files=all"),
          childHead: existsSync(childDir) ? short("symbolic-ref", "HEAD") : null,
          childSha: existsSync(childDir) ? short("rev-parse", "HEAD") : null,
          childWorktree: existsSync(childDir)
            ? short("status", "--porcelain=v1", "--untracked-files=all")
            : null,
        };
      },
    };
  }
  function attach(side: "parent" | "child", r: ReturnType<typeof repo>, base: string, head: string) {
    return ledger(
      side === "parent" ? parentSession : childSession,
      "attach",
      side === "parent" ? parent : child,
      ...r.bind(side),
      "--worktree",
      side === "parent" ? r.dir : r.childDir,
      "--base",
      base,
      "--head",
      head,
    );
  }
  function freeze(session: string, id: string, full = false) {
    s.privateFile(
      `.workbench/specs/${id}/${full ? "ssot" : "scope"}.md`,
      "Exercise parent and child evidence.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    if (full) {
      s.privateFile(
        `.workbench/specs/${id}/tech-spec.md`,
        "Run the real isolated check stage at the frozen Git candidate.\n",
      );
      s.privateFile(
        `.workbench/specs/${id}/test-spec.md`,
        "Prove current review coverage and verification witness at HEAD.\n",
      );
    }
    if (full) confirmFixtureSpec(s.work, id, session);
    return ledger(session, "freeze", id, "--lock-tests", "check.ts");
  }
  function review(
    side: "parent" | "child",
    r: ReturnType<typeof repo>,
    base: string,
    head: string,
    role = "quality",
  ) {
    const id = side === "parent" ? parent : child;
    const report = s.privateFile(
      `.workbench/runs/${id}/${r.name}-${role}-${base}-${head}.md`,
      `Inspected ${base}..${head} independently.\n`,
    );
    return ledger(
      side === "parent" ? parentSession : childSession,
      "review-record",
      id,
      ...r.bind(side),
      "--base",
      base,
      "--head",
      head,
      "--role",
      role,
      "--status",
      "pass",
      "--summary",
      "Reviewed fixture range",
      "--report",
      report,
      "--session-id",
      reviewSession(`${id}-${r.name}-${role}-reviewer`),
    );
  }
  function verify(side: "parent" | "child", r: ReturnType<typeof repo>, ...options: string[]) {
    const id = side === "parent" ? parent : child;
    const head = side === "parent" ? r.head() : r.childHead();
    const result = success(
      call(
        side === "parent" ? parentSession : childSession,
        "verify",
        "--task",
        id,
        "--repo",
        r.name,
        "--cwd",
        side === "parent" ? r.dir : r.childDir,
        "--mode",
        "all",
        ...options,
      ),
    );
    expect(result).toMatchObject({ ok: true, head, results: [{ exit_code: 0 }] });
    return result;
  }
  function push(side: "parent" | "child", r: ReturnType<typeof repo>) {
    const session = side === "parent" ? parentSession : childSession;
    const id = side === "parent" ? parent : child;
    const branch = r.branch(side);
    (side === "parent" ? r.git : r.short)("push", "origin", branch);
    return ledger(session, "push-sync", id, "--repo", r.name);
  }
  function status(id = parent): Status {
    return ledger(parentSession, "status", "--task", id, "--json");
  }
  function readiness(name?: RepoName): Readiness {
    const result = call(
      parentSession,
      "ledger",
      "readiness",
      parent,
      ...(name ? ["--repo", name] : []),
      "--json",
    );
    expect(result.out, result.err).toBeTruthy();
    const output = JSON.parse(result.out);
    expect(result.code, result.err || result.out).toBe(output.ready ? 0 : 1);
    return output;
  }
  function absorbArgs(...options: string[]) {
    return ["ledger", "absorb", parent, "--child", child, ...options];
  }
  function absorb(...options: string[]): AbsorbResult {
    return success(call(parentSession, ...absorbArgs(...options, "--json")));
  }
  function rejectAbsorb(
    diagnostic: RegExp,
    options: string[] = [],
    session = parentSession,
    command = absorbArgs(...options),
  ) {
    const before = snapshot(s.work);
    const result = call(session, ...command);
    refusal(result, diagnostic);
    expect(snapshot(s.work)).toEqual(before);
    return result.out + result.err;
  }
  function attachment(name: RepoName, id = parent) {
    const row = status(id).repos.find((entry) => entry.repo === name);
    expect(row).toBeDefined();
    return row!;
  }
  async function launch(...options: string[]) {
    const { argv, env } = args(parentSession, absorbArgs(...options, "--json"));
    const p = Bun.spawn(argv, { cwd: s.work, env, stdout: "pipe", stderr: "pipe" });
    const [code, out, err] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code, out, err };
  }
  function event(type: string, id = parent) {
    const found = status(id).events.findLast((e) => e.event_type === type);
    expect(found).toBeDefined();
    return found!;
  }
  function unsafeSql(statement: string) {
    const db = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"));
    try {
      db.run(statement);
    } finally {
      db.close();
    }
  }
  function closeChild(...options: string[]) {
    const result = ledger(childSession, "close", child, "--no-archive", ...options);
    expect(result.task.status).toBe("CLOSED");
    return event("TASK_CLOSED", child);
  }
  return {
    s,
    config,
    configure,
    repo,
    task,
    attach,
    freeze,
    review,
    verify,
    push,
    status,
    readiness,
    call,
    ledger,
    absorb,
    absorbArgs,
    rejectAbsorb,
    attachment,
    launch,
    event,
    unsafeSql,
    closeChild,
  };
}

export type AbsorbFixture = ReturnType<typeof absorbFixture>;
export type AbsorbRepo = ReturnType<AbsorbFixture["repo"]>;

/** Approve a test-only waiver via the public human prompt hook in the child fixture session. */
export function approveAbsorbWaiver(f: AbsorbFixture, id: string) {
  const result = Bun.spawnSync([process.execPath, join(kit, "src/bin/cli.ts"), "ledger-hook"], {
    cwd: f.s.work,
    env: f.s.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        cwd: f.s.work,
        session_id: childSession,
        prompt: `批准 ${id}`,
      }),
    ),
  });
  expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  expect(result.stdout.toString()).toContain(`${id} APPROVED`);
}
