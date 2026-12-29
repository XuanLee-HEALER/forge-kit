import { expect } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { kit, sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { reviewSession } from "../helpers/review-session";

export const parentSession = "fixture-parent-session";
export const childSession = "fixture-child-session";
export const candidateCli = join(kit, "src/bin/cli.ts");

export function parentFixture() {
  const s = sandbox();
  const config = {
    name: "Parent lifecycle",
    repos: ["app", "other", "fresh"],
    ledger: { enabled: true },
    guard: { protected_branches: ["main"], allow_protected_ff: ["main"] },
    extensions: {
      delivery: { endpoint: "local", stages: ["ship"] },
      verification: { environment: "isolated", stages: ["contract"] },
      stages: { contract: { action: "contract" } },
      actions: { contract: { purpose: "verify", argv: ["bun", "contract.ts"], inputs: ["contract.ts"] } },
    },
  };
  const configure = () => s.privateFile(".workbench/workbench.yaml", stringify(config));
  configure();
  for (const name of ["models.toml", "ship-policy.yaml"])
    s.privateFile(".workbench/" + name, readFileSync(join(kit, "templates", name), "utf8"));

  function invoke(cli: string, session: string, args: string[], cwd = s.work) {
    const p = Bun.spawnSync([process.execPath, cli, ...args], {
      cwd,
      env: { ...s.env, FORGE_SESSION_ID: session },
      timeout: 45_000,
    });
    return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
  }
  const call = (session: string, ...args: string[]) => invoke(candidateCli, session, ["ledger", ...args]);
  const ledger = (session: string, ...args: string[]) => success(call(session, ...args));
  const open = (session: string, id: string, endpoint = "local", ...options: string[]) =>
    ledger(session, "open", id, "--title", id, "--endpoint", endpoint, "--depth", "targeted", ...options);
  function reject(diagnostic: RegExp, session: string, ...args: string[]) {
    const before = snapshot(s.work);
    const result = call(session, ...args);
    refusal(result, diagnostic);
    expect(snapshot(s.work)).toEqual(before);
    return result.out + result.err;
  }
  function repo(name: string, defaultBranch = "main") {
    const dir = join(s.work, name);
    const bare = join(s.root, name + ".git");
    mkdirSync(dir);
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", defaultBranch);
    git("config", "user.name", "Parent fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(dir, "contract.ts"), 'console.log("parent fixture verification ran");\n');
    git("add", "--", "contract.ts");
    git("commit", "-m", "Baseline");
    const base = git("rev-parse", "HEAD");
    s.git(s.root, "init", "--bare", "-b", defaultBranch, bare);
    git("remote", "add", "origin", bare);
    git("push", "origin", defaultBranch);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/" + defaultBranch);
    function branchHead(branch: string) {
      return git("rev-parse", "refs/heads/" + branch);
    }
    function commit(branch: string, text: string) {
      git("switch", branch);
      writeFileSync(join(dir, text + ".txt"), text + "\n");
      git("add", "--", text + ".txt");
      git("commit", "-m", text, "--", text + ".txt");
      return branchHead(branch);
    }
    return { name, dir, bare, base, git, commit, branchHead };
  }
  type Repo = ReturnType<typeof repo>;
  function freeze(session: string, id: string, scope = "Exercise the parent readiness contract.") {
    s.privateFile(`.workbench/specs/${id}/scope.md`, scope + "\n\n## Assumptions & Missing Inputs\n- NONE\n");
    return ledger(session, "freeze", id, "--lock-tests", "contract.ts").spec.freeze_seq as number;
  }
  function recordReviewAndVerify(session: string, id: string, r: Repo, branch: string) {
    const head = r.branchHead(branch);
    const report = s.privateFile(`.workbench/runs/${id}/quality.md`, "Reviewed the contract range.\n");
    ledger(
      session,
      "review-record",
      id,
      "--repo",
      r.name,
      "--branch",
      branch,
      "--base",
      r.base,
      "--head",
      head,
      "--role",
      "quality",
      "--status",
      "pass",
      "--summary",
      "Reviewed the range",
      "--report",
      report,
      "--session-id",
      reviewSession(id + "-independent-reviewer"),
    );
    expect(
      success(
        invoke(candidateCli, session, ["verify", "--task", id, "--repo", r.name, "--mode", "all"], r.dir),
      ),
    ).toMatchObject({ ok: true, head, results: [{ exit_code: 0 }] });
  }
  function completeEvidence(session: string, id: string, r: Repo, branch: string) {
    freeze(session, id);
    recordReviewAndVerify(session, id, r, branch);
  }
  const status = (id: string) => ledger(parentSession, "status", "--task", id, "--json");
  return {
    s,
    config,
    configure,
    invoke,
    call,
    ledger,
    open,
    reject,
    repo,
    freeze,
    recordReviewAndVerify,
    completeEvidence,
    status,
  };
}

/** Each parent contract uses independent Git refs, session ownership and a SQLite ledger. */
export async function withParentFixture(run: (f: ReturnType<typeof parentFixture>) => unknown) {
  const f = parentFixture();
  try {
    await run(f);
  } finally {
    f.s.cleanup();
  }
}
