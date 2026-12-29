import { expect } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { configure, readyCandidate, record, type Fixture, type Repo } from "./evidence-fixture";
import { withLifecycle } from "./lifecycle-fixture";

export const session = "fixture-main";
export const timeout = 90_000;
export const releaseTag = "release-contract";
const host = "fixture-db.invalid";

type Pull = {
  url: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  baseRefOid: string;
  mergeCommit: { oid: string } | null;
  isCrossRepository: boolean;
  headRepository: { name: string };
  headRepositoryOwner: { login: string };
  statusCheckRollup: { name: string; status: string; conclusion: string }[];
  fixtureRepo: string;
  fixtureBranch: string;
  checks: { name: string; bucket: string }[];
};

export function withRunbook(candidate: string, run: (fixture: ReturnType<typeof createFixture>) => void) {
  withLifecycle(candidate, (f) => run(createFixture(f)));
}

function createFixture(f: Fixture) {
  const { s } = f;
  f.configure({ passes: true, endpoint: "prod" });
  configure(f, ["staging"]);
  const configPath = ".workbench/workbench.yaml";
  const config = parse(s.read(configPath));
  config.guard = {
    ...config.guard,
    prod_db_hosts: [host],
    prod_tag_patterns: ["^release-"],
  };
  s.privateFile(configPath, stringify(config));
  const platform = join(s.root, "platform");
  const gitPath = s.ok(["/bin/sh", "-c", "command -v git"]).trim();
  // Report the GitHub-style origin to PR metadata readers and keep Git transfers local.
  writeFileSync(
    join(s.bin, "git"),
    `#!/bin/sh
case " $* " in
  *" push "*|*" fetch "*|*" ls-remote "*)
    exec "${gitPath}" -c "url.${f.bare}.insteadOf=https://github.com/fixture/service.git" -c "url.${join(s.root, "sibling.git")}.insteadOf=https://github.com/fixture/sibling.git" "$@" ;;
  *) exec "${gitPath}" "$@" ;;
esac
`,
    { mode: 0o755 },
  );
  const platformCalls = join(s.root, "platform-calls");
  const dbCalls = join(s.root, "db-calls");
  const offline = join(s.root, "platform-offline");
  const stateFile = (number: number) => join(platform, String(number) + ".json");
  const platformLog = () => (existsSync(platformCalls) ? readFileSync(platformCalls, "utf8") : "");
  const sqlLog = () => (existsSync(dbCalls) ? readFileSync(dbCalls, "utf8") : "");
  // All platform writes go to a local bare repository. No gh or SQL client can reach a real service.
  writeFileSync(
    join(s.bin, "gh"),
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const directory = ${JSON.stringify(platform)};
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(platformCalls)}, JSON.stringify(args) + "\\n");
if (existsSync(${JSON.stringify(offline)})) process.exit(49);
const [group, command, identifier] = args;
if (group !== "pr") process.exit(48);
if (command === "list") { console.log("[]"); process.exit(0); }
const number = identifier?.split("/").at(-1);
const path = directory + "/" + number + ".json";
if (!existsSync(path)) process.exit(47);
const pr = JSON.parse(readFileSync(path, "utf8"));
if (command === "view") console.log(JSON.stringify(pr));
else if (command === "checks") {
  console.log(JSON.stringify(pr.checks));
  if (pr.checks.some(check => check.bucket !== "pass")) process.exit(1);
} else if (command === "merge" || command === "update-branch") {
  const match = args.indexOf("--match-head-commit");
  if (match >= 0 && args[match + 1] !== pr.headRefOid) process.exit(46);
  const git = (...gitArgs) => {
    const result = Bun.spawnSync(["git", ...gitArgs], { cwd: command === "merge" ? pr.fixtureRepo : pr.fixtureBranch, env: process.env });
    if (result.exitCode) throw new Error(result.stderr.toString());
    return result.stdout.toString().trim();
  };
  if (command === "merge") {
    git("merge", "--no-ff", "--no-edit", pr.headRefOid);
    git("push", "origin", "main");
    pr.state = "MERGED";
    pr.mergeCommit = { oid: git("rev-parse", "HEAD") };
  } else {
    git("rebase", "main");
    pr.headRefOid = git("rev-parse", "HEAD");
  }
  writeFileSync(path, JSON.stringify(pr));
} else process.exit(45);
`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(s.bin, "psql"),
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = args[args.indexOf("-f") + 1];
appendFileSync(${JSON.stringify(dbCalls)}, readFileSync(input, "utf8"));
`,
    { mode: 0o755 },
  );

  const main = f.initRepo("service");
  main.git("reset", "--hard", main.base);
  const bare = f.bare;
  const origin = (repo: Repo) =>
    repo.git("remote", "set-url", "origin", `https://github.com/fixture/${repo.name}.git`);
  origin(main);
  type Main = { repo: Repo; bare: string };
  const service = { repo: main, bare };
  function addSibling(): Main {
    const repo = f.initRepo("sibling");
    const bare = join(s.root, "sibling.git");
    repo.git("init", "--bare", "-b", "main", bare);
    repo.git("remote", "add", "origin", bare);
    origin(repo);
    repo.git("reset", "--hard", repo.base);
    repo.git("push", "origin", "main");
    return { repo, bare };
  }

  function writeCommit(target: Repo, file: string, contents: string, title: string) {
    writeFileSync(join(target.dir, file), contents);
    target.git("add", "--", file);
    target.git("commit", "-m", title, "--", file);
    return target.head();
  }

  function makePull(number: number, registry = service, endpoint = "prod", evidence = true) {
    const branch = "feature-" + number;
    const repo = f.checkout(registry.repo, branch, registry.repo.base);
    const file = "change-" + number + ".txt";
    const head = writeCommit(repo, file, "Approved feature " + number + "\n", "Feature " + number);
    const task = f.open(repo, "task-" + number, endpoint);
    readyCandidate(f, task);
    if (evidence) record(f, task, "staging");
    s.privateFile(
      "../platform/" + number + ".json",
      JSON.stringify({
        url: `https://github.com/fixture/${repo.name}/pull/${number}`,
        state: "OPEN",
        headRefName: branch,
        headRefOid: head,
        baseRefName: "main",
        baseRefOid: registry.repo.base,
        mergeCommit: null,
        isCrossRepository: false,
        headRepository: { name: repo.name },
        headRepositoryOwner: { login: "fixture" },
        statusCheckRollup: [{ name: "required-fixture", status: "COMPLETED", conclusion: "SUCCESS" }],
        fixtureRepo: registry.repo.dir,
        fixtureBranch: repo.dir,
        checks: [{ name: "required-fixture", bucket: "pass" }],
      } satisfies Pull),
    );
    expect(JSON.parse(s.ok(["gh", "pr", "view", String(number)], repo.dir)).headRefOid).toBe(head);
    return { number, repo, task, file, head };
  }

  function pull(number: number): Pull {
    return JSON.parse(readFileSync(stateFile(number), "utf8"));
  }

  function patchPull(number: number, patch: Partial<Pull>) {
    writeFileSync(stateFile(number), JSON.stringify({ ...pull(number), ...patch }));
  }

  const beforeRemote = (repo = service, tag = releaseTag) =>
    s
      .git(s.root, "--git-dir", repo.bare, "for-each-ref", "--format=%(objectname)", "refs/tags/" + tag)
      .trim();
  const currentMain = (repo = service) =>
    s.git(s.root, "--git-dir", repo.bare, "rev-parse", "refs/heads/main").trim();

  function guarded(command: string, cwd = main.dir, userSession = session) {
    const result = Bun.spawnSync([s.forge, "guard"], {
      cwd: s.work,
      env: s.env,
      stdin: Buffer.from(
        JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd,
          session_id: userSession,
          tool_name: "Bash",
          tool_input: { command },
        }),
      ),
      timeout: 15_000,
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const output = result.stdout.toString().trim();
    return output
      ? (JSON.parse(output).hookSpecificOutput as {
          permissionDecision: string;
          permissionDecisionReason: string;
        })
      : undefined;
  }

  function execute(command: string, cwd = main.dir, userSession = session) {
    const decision = guarded(command, cwd, userSession);
    expect(decision?.permissionDecision, decision?.permissionDecisionReason).not.toBe("deny");
    return s.ok(["/bin/sh", "-c", command], cwd);
  }

  function deny(command: string, cwd = main.dir, userSession = session) {
    const decision = guarded(command, cwd, userSession);
    expect(decision, command).toMatchObject({ permissionDecision: "deny" });
    return decision!.permissionDecisionReason;
  }

  const tagCommand = (tag = releaseTag, remote = "origin") => `git push ${remote} refs/tags/${tag}`;
  const tag = (target: string, name = releaseTag, repo = main) => repo.git("tag", "-f", name, target);
  const mergeCommand = (pr: ReturnType<typeof makePull>, target = main) =>
    `gh pr merge ${pr.number} --repo fixture/${target.name} --merge --match-head-commit ${pull(pr.number).headRefOid}`;
  const syncCommand = (pr: ReturnType<typeof makePull>) =>
    `gh pr update-branch ${pr.number} --repo fixture/${pr.repo.name} --rebase`;
  const migration = s.privateFile(
    ".workbench/runs/fixture/migrate.sql",
    "ALTER TABLE fixture ADD COLUMN verified int;\n",
  );
  const sqlCommand = `psql -h ${host} -f "${migration}"`;
  const create = (...flags: string[]) =>
    f.call("ledger", "runbook", "create", "--title", "Contract release", ...flags);
  const show = (id: string) => f.ledger("runbook", "show", id);
  const list = () => f.ledger("runbook", "list");
  const approve = (id: string) => {
    const response = f.approve(id);
    expect(show(id).status).toBe("APPROVED");
    return response.map(({ text }) => text).join("\n");
  };

  function offlinePlatform(run: () => void) {
    const before = platformLog();
    writeFileSync(offline, "");
    try {
      run();
      expect(platformLog()).toBe(before);
    } finally {
      rmSync(offline);
    }
  }

  function unavailableLedger(run: () => void) {
    const path = join(s.work, ".workbench/ledger");
    const saved = path + ".fixture-backup";
    renameSync(path, saved);
    writeFileSync(path, "ledger directory temporarily unavailable");
    try {
      run();
    } finally {
      rmSync(path);
      renameSync(saved, path);
    }
  }

  function withFutureClock(run: () => void) {
    const clock = s.privateFile(
      ".workbench/runs/fixture/clock.ts",
      `
      const actualNow = Date.now();
      const future = actualNow + 7 * 24 * 60 * 60 * 1000;
      globalThis.Date = new Proxy(Date, {
        apply(actual) { return new actual(future).toString(); },
        construct(actual, args, target) { return Reflect.construct(actual, args.length ? args : [future], target); },
        get(actual, key) { return key === "now" ? () => future : Reflect.get(actual, key); },
      });
    `,
    );
    s.env.BUN_OPTIONS = "--preload " + clock;
    try {
      run();
    } finally {
      delete s.env.BUN_OPTIONS;
    }
  }

  type PullHandle = ReturnType<typeof makePull>;
  function flags(pulls: PullHandle[], ...actions: string[]) {
    return [
      ...pulls.flatMap((pr) => ["--task", pr.task.id]),
      ...pulls.flatMap((pr) => ["--pr", `${pr.repo.name}:${pr.number}`]),
      ...actions,
    ];
  }

  function book(pulls: PullHandle[], ...actions: string[]) {
    const result = create(...flags(pulls, ...actions));
    expect(result.code, result.out + result.err + platformLog()).toBe(0);
    return JSON.parse(result.out);
  }

  return {
    f,
    s,
    service,
    addSibling,
    makePull,
    writeCommit,
    pull,
    patchPull,
    beforeRemote,
    currentMain,
    execute,
    deny,
    tagCommand,
    tag,
    mergeCommand,
    syncCommand,
    sqlCommand,
    sqlLog,
    create,
    show,
    list,
    approve,
    offlinePlatform,
    unavailableLedger,
    withFutureClock,
    flags,
    book,
    afterTag: ["--tag", `service:${releaseTag}:after-merge`] as const,
    sqlFlag: `${host}:${migration}`,
  };
}
