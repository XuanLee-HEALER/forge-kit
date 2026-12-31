import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stringify } from "yaml";
import { Ledger } from "../../src/ledger/store";
import { ledgerScope } from "../../src/workbench-ops/wb-git-sweep-plan";
import { isolateHome } from "../helpers/hermetic";
import { nativeReview } from "../helpers/native-review";

isolateHome();
setDefaultTimeout(20_000);

const cliPath = new URL("../../src/bin/cli.ts", import.meta.url).pathname;
const owner = "fixture-org";
const host = "example.invalid";
const repoName = "fixture-repo";
const slug = `${host}/${owner}/${repoName}`;
const otherRepo = "other-repo";
const originUrl = (repo: string) => `git@${host}:${owner}/${repo}.git`;
let root: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "forge-sweep-")));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Branch = { name: string; tip: string; worktree: string };
type PrEvidence = {
  url: string;
  state: string;
  baseRefName: string;
  headRefName: string;
  headRefOid: string;
  isCrossRepository: boolean;
  headRepository: { name: string };
  headRepositoryOwner: { login: string };
  mergeCommit?: { oid: string };
};
type GhState = {
  prs?: Record<string, Partial<PrEvidence>>;
  open?: string[];
  race?: string[];
};

function fixture() {
  const repo = join(root, repoName);
  const remote = join(root, "origin.git");
  const otherRemote = join(root, "other.git");
  const wb = join(root, ".workbench");
  const gh = join(wb, "fixture-gh");
  const ssh = join(wb, "fixture-ssh");
  const ghState = join(wb, "gh-state.json");
  const ghCalls = join(wb, "gh-calls.jsonl");
  const log = join(wb, "sweep-log.jsonl");
  const env = {
    ...process.env,
    FORGE_WORKBENCH_ROOT: root,
    FORGE_GH_BIN: gh,
    SWEEP_FIXTURE_GH_STATE: ghState,
    SWEEP_FIXTURE_GH_CALLS: ghCalls,
    GIT_ALLOW_PROTOCOL: "file:ssh",
    GIT_SSH_COMMAND: Bun.$.escape(ssh),
    GIT_SSH_VARIANT: "simple",
  };
  mkdirSync(repo);
  mkdirSync(remote);
  mkdirSync(wb);

  function run(dir: string, args: string[]) {
    const result = Bun.spawnSync(args, { cwd: dir, env });
    return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
  }

  function git(dir: string, ...args: string[]) {
    const result = run(dir, ["git", ...args]);
    expect(result.code, result.err).toBe(0);
    return result.out.trim();
  }

  // Keep hosted URLs visible to Git while routing the wire protocol to local bare repositories.
  writeFileSync(
    ssh,
    `#!${process.execPath}
const [host, command] = process.argv.slice(2);
const match = /^git-(upload-pack|receive-pack) '([^']+)'$/.exec(command ?? "");
if (host !== ${JSON.stringify(`git@${host}`)} || !match) process.exit(2);
const targets = ${JSON.stringify({
      [`${owner}/${repoName}.git`]: remote,
      [`${owner}/${otherRepo}.git`]: otherRemote,
    })};
const target = targets[match[2]];
if (!target) process.exit(2);
const result = Bun.spawnSync(["git", match[1], target], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(result.exitCode);
`,
    { mode: 0o700 },
  );

  function configure(protectedBranches = ["main"], extensions?: object) {
    writeFileSync(
      join(wb, "workbench.yaml"),
      stringify({
        name: "fixture",
        repos: [repoName],
        git_org: owner,
        guard: { protected_branches: protectedBranches },
        extensions,
      }),
    );
  }

  configure();
  writeFileSync(
    gh,
    `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = JSON.parse(readFileSync(process.env.SWEEP_FIXTURE_GH_STATE, "utf8"));
const log = process.env.SWEEP_FIXTURE_GH_CALLS;
const previous = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").map(JSON.parse) : [];
appendFileSync(log, JSON.stringify(args) + "\\n");
if (args[0] !== "pr" || args[args.indexOf("--repo") + 1] !== ${JSON.stringify(slug)}) process.exit(2);
if (args[1] === "list" && args[args.indexOf("--state") + 1] === "open") {
  if (state.race && previous.filter((call) => call[1] === "list").length === 1) {
    const result = Bun.spawnSync(state.race);
    if (result.exitCode !== 0) process.exit(3);
  }
  console.log(JSON.stringify((state.open ?? []).map((headRefName) => ({ headRefName }))));
} else if (args[1] === "view" && state.prs?.[args[2]]) {
  console.log(JSON.stringify(state.prs[args[2]]));
} else {
  process.exit(1);
}
`,
    { mode: 0o700 },
  );

  function respond(state: GhState = {}) {
    writeFileSync(ghState, JSON.stringify(state));
    rmSync(ghCalls, { force: true });
  }

  respond();
  git(remote, "init", "--bare", "-b", "main");
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.invalid");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "remote", "add", "origin", originUrl(repoName));
  git(repo, "commit", "--allow-empty", "-m", "base");
  const base = git(repo, "rev-parse", "HEAD");

  function branch(name: string, mode: "merge" | "squash" | "unmerged", owned = true): Branch {
    const worktree = join(wb, `checkout-${name}`);
    git(repo, "worktree", "add", "-b", name, worktree, base);
    writeFileSync(join(worktree, `${name}.txt`), `${name}\n`);
    git(worktree, "add", "--", `${name}.txt`);
    git(
      worktree,
      "commit",
      "--author",
      owned ? "Fixture <fixture@example.invalid>" : "Other Fixture <other@example.invalid>",
      "-m",
      name,
    );
    const tip = git(worktree, "rev-parse", "HEAD");
    if (mode === "merge") git(repo, "merge", "--no-ff", name, "-m", `Merge ${name}`);
    if (mode === "squash") {
      git(repo, "merge", "--squash", name);
      git(repo, "commit", "-m", `Squash ${name}`);
    }
    git(repo, "push", "origin", "main", name);
    git(repo, "fetch", "origin", "+refs/heads/*:refs/remotes/origin/*");
    return { name, tip, worktree };
  }

  function pr(branch: Branch): PrEvidence {
    return {
      url: `https://${slug}/pull/1`,
      state: "MERGED",
      baseRefName: "main",
      headRefName: branch.name,
      headRefOid: branch.tip,
      isCrossRepository: false,
      headRepository: { name: repoName },
      headRepositoryOwner: { login: owner },
    };
  }

  function open(task: string, branch: Branch) {
    const ledger = new Ledger(root);
    try {
      ledger.openTask({
        task_id: task,
        title: task,
        endpoint: "local",
        depth: "targeted",
        repo: repoName,
        branch: branch.name,
        worktree: branch.worktree,
        base_sha: base,
        head_sha: branch.tip,
      });
    } finally {
      ledger.closeDb();
    }
  }

  function cli(...args: string[]) {
    return run(root, [process.execPath, cliPath, ...args]);
  }

  function close(task: string, force = true) {
    // Exercise the public close path while waiving development readiness in this cleanup fixture.
    const result = cli(
      "ledger",
      "close",
      task,
      "--no-archive",
      ...(force ? ["--force", "--reason", "Sweep fixture"] : []),
    );
    expect(result.code, result.err).toBe(0);
    const payload = JSON.parse(result.out);
    expect(payload.task.status).toBe("CLOSED");
    return payload.sweepable;
  }

  function sweep(args: string[], apply = false) {
    return cli("git", "sweep", "--no-fetch", ...args, ...(apply ? ["--apply"] : []));
  }

  function refs(branch: Branch) {
    const read = (dir: string, ref: string) => run(dir, ["git", "rev-parse", "--verify", ref]);
    const local = read(repo, `refs/heads/${branch.name}`);
    const origin = read(remote, `refs/heads/${branch.name}`);
    return [local.code === 0 && local.out.trim(), origin.code === 0 && origin.out.trim()];
  }

  function assertRetained(branch: Branch, local = branch.tip, origin = branch.tip) {
    expect(refs(branch)).toEqual([local, origin]);
    expect(existsSync(join(branch.worktree, `${branch.name}.txt`))).toBe(true);
  }

  return {
    repo,
    remote,
    otherRemote,
    base,
    log,
    ghCalls,
    git,
    branch,
    pr,
    open,
    cli,
    close,
    sweep,
    refs,
    assertRetained,
    configure,
    respond,
  };
}

function planned(out: string, kind: "local" | "remote") {
  return out
    .split("\n")
    .flatMap((line) => {
      const match = line.match(/^  (local|remote) +([^ ]+)(?: \([0-9a-f]+\))?$/);
      return match?.[1] === kind ? [match[2]] : [];
    })
    .sort();
}

function taskArgs(...tasks: string[]) {
  return tasks.flatMap((task) => ["--task", task]);
}

test("T14 closes with a hint and sweeps only the selected ancestor and GitHub-proven tips", () => {
  const f = fixture();
  const ancestor = f.branch("ancestor", "merge", false);
  const squashed = f.branch("squashed", "squash");
  const unselected = f.branch("unselected", "merge");
  const unmerged = f.branch("unmerged", "unmerged");
  const ancestry = (branch: Branch) =>
    Bun.spawnSync(["git", "-C", f.repo, "merge-base", "--is-ancestor", branch.tip, "origin/main"]).exitCode;
  expect(ancestry(ancestor)).toBe(0);
  expect(ancestry(squashed)).toBe(1);
  f.respond({ prs: { [squashed.name]: f.pr(squashed) } });

  for (const branch of [ancestor, squashed, unselected, unmerged]) {
    f.open(branch.name, branch);
    expect(f.close(branch.name)).toEqual({
      branches: branch === unmerged ? [] : [{ repo: repoName, branch: branch.name }],
      command: `forge git sweep --task ${branch.name}`,
    });
    f.assertRetained(branch);
  }
  expect(existsSync(f.log)).toBe(false);
  const help = f.cli("git", "sweep", "--help");
  expect(help.code, help.err).toBe(0);
  expect(help.out).toMatch(/--task <id>\s+Repeat/);

  const selection = taskArgs(ancestor.name, squashed.name, squashed.name);
  const branches = [ancestor, squashed, unselected, unmerged];
  const snapshot = () => {
    const ledger = new Ledger(root, { readonly: true });
    try {
      return {
        local: f.git(f.repo, "show-ref"),
        remote: f.git(f.remote, "show-ref"),
        worktrees: f.git(f.repo, "worktree", "list", "--porcelain"),
        files: branches.map((branch) => [
          readFileSync(join(branch.worktree, branch.name + ".txt"), "utf8"),
          f.git(branch.worktree, "status", "--porcelain"),
        ]),
        events: branches.map((branch) => ledger.getTaskEvents(branch.name)),
      };
    } finally {
      ledger.closeDb();
    }
  };
  const before = snapshot();
  const invalid = f.sweep([...selection, ...taskArgs("unknown-task")]);
  expect(invalid.code).not.toBe(0);
  expect(invalid.err).toContain("Task not found: unknown-task");
  expect(snapshot()).toEqual(before);
  const preview = f.sweep(selection);
  expect(preview.code, preview.err).toBe(0);
  expect(planned(preview.out, "local")).toEqual([ancestor.name, squashed.name]);
  expect(planned(preview.out, "remote")).toEqual([squashed.name]);
  expect(preview.out).toContain("would remove clean worktree");
  expect(preview.out).toContain("remote branch ownership could not be verified");
  expect(snapshot()).toEqual(before);
  for (const branch of [ancestor, squashed, unselected, unmerged]) f.assertRetained(branch);
  expect(existsSync(f.log)).toBe(false);

  const all = f.sweep([]);
  expect(all.code, all.err).toBe(0);
  expect(planned(all.out, "local")).toEqual([ancestor.name, squashed.name, unselected.name]);
  expect(planned(all.out, "remote")).toEqual([squashed.name, unselected.name]);

  const applied = f.sweep(selection, true);
  expect(applied.code, applied.err).toBe(0);
  expect(f.refs(ancestor)).toEqual([false, ancestor.tip]);
  expect(f.refs(squashed)).toEqual([false, false]);
  expect(existsSync(ancestor.worktree)).toBe(false);
  expect(existsSync(squashed.worktree)).toBe(false);
  f.assertRetained(unselected);
  f.assertRetained(unmerged);
  const receipts = readFileSync(f.log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(receipts).toHaveLength(5);
  expect(receipts.map(({ branch, kind }) => `${branch}:${kind}`).sort()).toEqual([
    "ancestor:local",
    "ancestor:worktree",
    "squashed:local",
    "squashed:remote",
    "squashed:worktree",
  ]);
  for (const receipt of receipts) {
    const branch = receipt.branch === ancestor.name ? ancestor : squashed;
    expect(receipt).toMatchObject({ repo: repoName, sha: branch.tip, deleted: true });
    if (receipt.kind === "worktree") expect(receipt.path).toBe(branch.worktree);
  }
});

test("T14 uses the close-recorded merge after the live merged PR becomes unavailable", () => {
  const f = fixture();
  const branch = f.branch("ledger-squash", "squash");
  const task = "ledger-merge";
  const mergeCommit = { oid: f.git(f.repo, "rev-parse", "refs/remotes/origin/main") };
  f.open(task, branch);
  const wb = join(root, ".workbench");
  for (const name of ["models.toml", "ship-policy.yaml"])
    copyFileSync(join(import.meta.dir, "../../templates", name), join(wb, name));
  f.configure(["main"], {
    actions: {
      test: {
        purpose: "verify",
        argv: [
          "bun",
          "-e",
          "if ((await Bun.file('ledger-squash.txt').text()) !== 'ledger-squash\\n') process.exit(1);",
        ],
      },
    },
    stages: { test: { action: "test" } },
    verification: { stages: ["test"] },
  });
  const specs = join(wb, "specs", task);
  mkdirSync(specs, { recursive: true });
  writeFileSync(
    join(specs, "scope.md"),
    "Verify that the close witness survives an unavailable merged PR.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  const frozen = f.cli("ledger", "freeze", task);
  expect(frozen.code, frozen.err).toBe(0);
  const verified = f.cli("verify", "--task", task, "--repo", repoName, "--mode", "all");
  expect(verified.code, verified.err + verified.out).toBe(0);
  const ledger = new Ledger(root);
  try {
    nativeReview(ledger, task, { repo: repoName, branch: branch.name, head: branch.tip, base: f.base });
  } finally {
    ledger.closeDb();
  }
  f.respond({ prs: { [branch.name]: { ...f.pr(branch), mergeCommit } } });
  expect(f.close(task, false)).toEqual({
    branches: [{ repo: repoName, branch: branch.name }],
    command: `forge git sweep --task ${task}`,
  });
  f.assertRetained(branch);
  expect(existsSync(f.log)).toBe(false);

  const selection = taskArgs(task);
  f.respond({ open: [branch.name] });
  assertSkipped(f, branch, selection, "open PR, skipped");
  f.respond();
  const result = f.sweep(selection, true);
  expect(result.code, result.err).toBe(0);
  expect(f.refs(branch)).toEqual([false, false]);
  expect(existsSync(branch.worktree)).toBe(false);
});

test.each(["separate", "multiple"] as const)(
  "T14 retains both remote refs with %s push destinations",
  (destinations) => {
    const f = fixture();
    const branch = f.branch("owned-ancestor", "merge");
    f.open(branch.name, branch);
    f.close(branch.name);
    f.git(root, "init", "--bare", "-b", "main", f.otherRemote);
    const otherUrl = originUrl(otherRepo);
    f.git(f.repo, "push", otherUrl, "main", branch.name);
    if (destinations === "multiple")
      f.git(f.repo, "config", "--add", "remote.origin.pushurl", originUrl(repoName));
    f.git(f.repo, "config", "--add", "remote.origin.pushurl", otherUrl);

    const selection = taskArgs(branch.name);
    const preview = f.sweep(selection);
    expect(preview.code, preview.err).toBe(0);
    expect(planned(preview.out, "local")).toEqual([branch.name]);
    expect(planned(preview.out, "remote")).toEqual([]);
    expect(preview.out).toContain("remote branch ownership could not be verified");
    f.assertRetained(branch);

    const applied = f.sweep(selection, true);
    expect(applied.code, applied.err).toBe(0);
    expect(f.refs(branch)).toEqual([false, branch.tip]);
    expect(f.git(f.otherRemote, "rev-parse", `refs/heads/${branch.name}`)).toBe(branch.tip);
    expect(existsSync(branch.worktree)).toBe(false);
    const receipts = readFileSync(f.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(receipts.map(({ kind }) => kind)).toEqual(["worktree", "local"]);
  },
);

function assertSkipped(
  f: ReturnType<typeof fixture>,
  branch: Branch,
  args: string[],
  diagnostic: string,
  local = branch.tip,
) {
  for (const apply of [false, true]) {
    const result = f.sweep(args, apply);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain(diagnostic);
    expect(planned(result.out, "local")).not.toContain(branch.name);
    expect(planned(result.out, "remote")).not.toContain(branch.name);
    f.assertRetained(branch, local);
    expect(existsSync(f.log)).toBe(false);
  }
}

test("T15 validates every task before scanning and protects branches claimed by active tasks", () => {
  const f = fixture();
  const branch = f.branch("claimed", "merge");
  f.open("completed-claim", branch);
  f.close("completed-claim");
  const completed = taskArgs("completed-claim");
  expect(planned(f.sweep(completed).out, "local")).toEqual([branch.name]);

  f.open("active-claim", branch);
  for (const status of ["OPEN", "HANDED_OFF"]) {
    if (status === "HANDED_OFF") {
      // The branch remains attached through handoff. This fixture isolates the status guard.
      const ledger = new Ledger(root);
      try {
        ledger.db.query("UPDATE tasks SET status = 'HANDED_OFF' WHERE task_id = ?").run("active-claim");
      } finally {
        ledger.closeDb();
      }
    }
    assertSkipped(f, branch, completed, "protected by active task ledger");
    f.respond();
    const mixed = f.sweep([...completed, ...taskArgs("active-claim")], true);
    expect(mixed.code).not.toBe(0);
    expect(mixed.err).toContain("Sweep requires a CLOSED task: active-claim");
    expect(existsSync(f.ghCalls)).toBe(false);
    expect(existsSync(f.log)).toBe(false);
    f.assertRetained(branch);
  }

  const missing = f.sweep([...completed, ...taskArgs("missing-task")], true);
  expect(missing.code).not.toBe(0);
  expect(missing.err).toContain("Task not found: missing-task");
  expect(existsSync(f.ghCalls)).toBe(false);
  expect(existsSync(f.log)).toBe(false);
  f.assertRetained(branch);
});

test("T15 preserves protected, kept, dirty and open-PR branches in preview and apply", () => {
  const f = fixture();
  const branch = f.branch("protected", "merge");
  f.open("completed-feature", branch);
  f.close("completed-feature");
  const selection = taskArgs("completed-feature");
  expect(planned(f.sweep(selection).out, "local")).toEqual([branch.name]);

  f.configure(["main", branch.name]);
  assertSkipped(f, branch, selection, "protected branch, skipped");
  f.configure();
  assertSkipped(f, branch, [...selection, "--keep", "^protected$"], "protected branch, skipped");

  f.respond({ open: [branch.name] });
  assertSkipped(f, branch, selection, "open PR, skipped");
  f.respond();
  const dirty = join(branch.worktree, "untracked.txt");
  writeFileSync(dirty, "local work\n");
  assertSkipped(f, branch, selection, "dirty or unverifiable, skipped");
  expect(readFileSync(dirty, "utf8")).toBe("local work\n");
  rmSync(dirty);
  expect(planned(f.sweep(selection).out, "local")).toEqual([branch.name]);
});

test("T15 preserves exact tips until GitHub proves the correct repository, target and merge", () => {
  const f = fixture();
  const branch = f.branch("unproven", "squash");
  const proof = f.pr(branch);
  f.open("completed-squash", branch);
  f.close("completed-squash");
  const selection = taskArgs("completed-squash");
  const assertUnproven = (local = branch.tip) =>
    assertSkipped(f, branch, selection, "exact tip merge evidence unavailable", local);
  for (const invalid of [
    undefined,
    { ...proof, state: "CLOSED" },
    { ...proof, headRefOid: f.base },
    { url: proof.url, state: proof.state, headRefName: proof.headRefName },
    { ...proof, url: `https://${host}/${owner}/other-repo/pull/1` },
    { ...proof, baseRefName: "another-target" },
  ]) {
    f.respond({ prs: invalid ? { [branch.name]: invalid } : {} });
    assertUnproven();
  }

  f.respond({ prs: { [branch.name]: proof } });
  const retry = f.sweep(selection);
  expect(retry.code, retry.err).toBe(0);
  expect(planned(retry.out, "local")).toEqual([branch.name]);
  expect(planned(retry.out, "remote")).toEqual([branch.name]);
  f.assertRetained(branch);

  f.git(branch.worktree, "commit", "--allow-empty", "-m", "Advance after merge");
  const advanced = f.git(branch.worktree, "rev-parse", "HEAD");
  assertUnproven(advanced);
});

test.each(["dirty worktree", "moved tip"] as const)(
  "T15 rechecks an initially eligible worktree after a %s race during apply",
  (race) => {
    const f = fixture();
    const branch = f.branch("racing", "squash");
    f.open("completed-race", branch);
    f.close("completed-race");
    const prs = { [branch.name]: f.pr(branch) };
    const selection = taskArgs("completed-race");
    f.respond({ prs });
    expect(planned(f.sweep(selection).out, "local")).toEqual([branch.name]);
    const dirty = join(branch.worktree, "during-apply");
    f.respond({
      prs,
      race:
        race === "dirty worktree"
          ? [process.execPath, "-e", "await Bun.write(process.argv[1], 'local work');", dirty]
          : ["git", "-C", branch.worktree, "commit", "--allow-empty", "-m", "Advance during apply"],
    });
    const result = f.sweep(selection, true);
    expect(result.code, result.err).toBe(0);
    expect(result.out).toContain("worktree protections or version could not be reverified, skipped");
    if (race === "dirty worktree") expect(readFileSync(dirty, "utf8")).toBe("local work");
    const current = f.git(branch.worktree, "rev-parse", "HEAD");
    if (race === "moved tip") expect(current).not.toBe(branch.tip);
    else expect(current).toBe(branch.tip);
    f.assertRetained(branch, current);
    expect(existsSync(f.log)).toBe(false);
  },
);

test("T15 keeps the remote branch when its live tip advances before deletion", () => {
  const f = fixture();
  const branch = f.branch("remote-race", "squash");
  const main = f.git(f.repo, "rev-parse", "refs/heads/main");
  f.open("completed-remote", branch);
  f.close("completed-remote");
  const prs = { [branch.name]: f.pr(branch) };
  const selection = taskArgs("completed-remote");
  f.respond({ prs });
  expect(planned(f.sweep(selection).out, "remote")).toEqual([branch.name]);

  f.respond({ prs, race: ["git", "-C", f.remote, "update-ref", `refs/heads/${branch.name}`, main] });
  const result = f.sweep(selection, true);
  expect(result.code, result.err).toBe(0);
  expect(result.out).toContain("failed to delete remote ref");
  expect(f.refs(branch)).toEqual([false, main]);
  expect(existsSync(branch.worktree)).toBe(false);
  const receipts = readFileSync(f.log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(receipts.map(({ kind, deleted }) => ({ kind, deleted }))).toEqual([
    { kind: "worktree", deleted: true },
    { kind: "local", deleted: true },
    { kind: "remote", deleted: false },
  ]);
});

test("D03 sweep snapshot reads and callback exceptions release the standard ledger transaction", () => {
  const f = fixture();
  const branch = f.branch("snapshot", "merge");
  expect(ledgerScope(root, []).closed.size).toBe(0);
  expect(() => ledgerScope(root, ["missing-task"])).toThrow("Task not found: missing-task");
  f.open("snapshot-task", branch);
  f.close("snapshot-task");
  const ledger = new Ledger(root, { readonly: true });
  try {
    const snapshot = () => {
      expect(ledger.db.inTransaction).toBe(true);
      return {
        task: ledger.getTask("snapshot-task"),
        repos: ledger.getTaskRepos("snapshot-task"),
        events: ledger.getTaskEvents("snapshot-task"),
      };
    };
    const first = ledger.db.transaction(snapshot)();
    expect(first.task?.status).toBe("CLOSED");
    expect(first.repos).toContainEqual(expect.objectContaining({ branch: branch.name }));
    expect(first.events.length).toBeGreaterThan(0);
    expect(ledger.db.inTransaction).toBe(false);
    const failure = new Error("Fixture callback failed");
    let actual: unknown;
    try {
      ledger.db.transaction(() => {
        expect(snapshot()).toEqual(first);
        throw failure;
      })();
    } catch (error) {
      actual = error;
    }
    expect(actual).toBe(failure);
    expect(ledger.db.inTransaction).toBe(false);
    expect(ledger.db.transaction(snapshot)()).toEqual(first);
  } finally {
    ledger.closeDb();
  }
  expect(() => ledgerScope(root, ["missing-task"])).toThrow("Task not found: missing-task");
  const another = f.branch("active", "unmerged");
  f.open("active-task", another);
  const scope = ledgerScope(root, ["snapshot-task"]);
  expect(scope.closed.get(repoName)).toEqual(new Set([branch.name]));
  const preview = f.sweep(taskArgs("snapshot-task"));
  expect(preview.code, preview.err).toBe(0);
  expect(planned(preview.out, "local")).toEqual([branch.name]);
  f.assertRetained(branch);
  f.assertRetained(another);

  // Historical ledgers predate the runbooks table. A read-only sweep must not migrate them.
  const historical = new Ledger(root);
  try {
    historical.db.exec("DROP TABLE runbooks");
  } finally {
    historical.closeDb();
  }
  const historicalPreview = f.sweep(taskArgs("snapshot-task"));
  expect(historicalPreview.code, historicalPreview.err).toBe(0);
  expect(planned(historicalPreview.out, "local")).toEqual([branch.name]);
  const existing = new Ledger(root, { readonly: true });
  try {
    expect(existing.db.query("SELECT 1 FROM sqlite_master WHERE name = 'runbooks'").get()).toBeNull();
  } finally {
    existing.closeDb();
  }
});
