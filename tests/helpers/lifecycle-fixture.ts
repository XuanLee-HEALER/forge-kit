import { expect } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { sandbox } from "./sandbox";
import { reviewSession } from "./review-session";

export type CommandResult = ReturnType<ReturnType<typeof sandbox>["run"]>;

interface TaskEvent {
  event_type: string;
  task_id: string;
  branch: string;
  seq: number;
  payload_json: string;
  repo: string;
  sha: string;
}

export function success(result: CommandResult) {
  expect(result.code, result.out + result.err).toBe(0);
  return JSON.parse(result.out);
}

export function refusal(result: CommandResult, diagnostic: RegExp) {
  expect(result.code, result.out + result.err).not.toBe(0);
  expect(result.out + result.err).toMatch(diagnostic);
}

/** Open an isolated installation, allowing a regression to select the public verify entry point. */
export function withLifecycle(
  candidate: string,
  run: (f: ReturnType<typeof lifecycle>) => void,
  verifyEntry?: (root: string) => string[],
) {
  const s = sandbox();
  try {
    run(lifecycle(s, candidate, verifyEntry?.(s.root)));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

/** Keep the disposable installation alive through asynchronous public reads. */
export async function withAsyncLifecycle(
  candidate: string,
  run: (f: ReturnType<typeof lifecycle>) => Promise<void>,
) {
  const s = sandbox();
  try {
    await run(lifecycle(s, candidate));
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}

function lifecycle(s: ReturnType<typeof sandbox>, candidate: string, verifyCommand?: string[]) {
  s.ok([candidate, "init", s.work]);
  s.ok([candidate, "sync", s.work]);
  s.env.FORGE_SESSION_ID = "fixture-main";
  const configPath = join(s.work, ".workbench/workbench.yaml");
  const config = parse(readFileSync(configPath, "utf8"));
  const stageTrace = join(s.root, "stages.log");
  const failureFlag = join(s.root, "integration-fail");
  const names = ["compile", "baseline", "integration"] as const;
  const sources = Object.fromEntries(
    names.map((name, index) => [
      name,
      `
    import { appendFileSync, existsSync } from "node:fs";
    const code = ${index === 1 ? 19 : index === 2 ? `existsSync(${JSON.stringify(failureFlag)}) ? 23 : 0` : 0};
    appendFileSync(${JSON.stringify(stageTrace)}, ${JSON.stringify(name + ":")} + code + "\\n");
    console.log(${JSON.stringify(index === 0 ? "FAIL 9 tests" : index === 1 ? "PASS 9 tests" : "INTEGRATION executed")});
    process.exit(code);
  `,
    ]),
  );
  function configure({
    policyChange = false,
    failFast = false,
    endpoint = "local",
    passes = false,
    siblingPasses = false,
    customBlocks = [] as string[],
  } = {}) {
    const actions = Object.fromEntries(
      names.map((name) => [
        name,
        {
          purpose: "verify",
          argv: [
            "bun",
            "-e",
            (passes && name === "baseline" ? sources[name].replace("code = 19", "code = 0") : sources[name]) +
              (policyChange ? "\n// new policy" : ""),
          ],
        },
      ]),
    );
    const stages = Object.fromEntries(names.map((name) => [name, { action: name }]));
    writeFileSync(
      configPath,
      stringify({
        ...config,
        repos: ["service", "sibling"],
        guard: {
          ...config.guard,
          protected_branches: ["main"],
          allow_protected_ff: ["main"],
          custom_block_patterns: customBlocks,
        },
        extensions: {
          actions,
          stages,
          verification: {
            stages: names,
            ...(failFast && { fail_fast: true }),
            ...(siblingPasses ? { repos: { sibling: { stages: ["compile"] } } } : {}),
          },
          delivery: { endpoint },
        },
      }),
    );
  }
  configure();
  const call = (...args: string[]) => {
    const command = args[0] === "verify" && verifyCommand ? verifyCommand : [s.forge];
    return s.run([...command, ...args]);
  };
  const json = (...args: string[]) => success(call(...args));
  const ledger = (...args: string[]) => json("ledger", ...args);
  const bare = join(s.root, "origin.git");
  s.git(s.root, "init", "--bare", "-b", "main", bare);
  function repoHandle(name: string, dir: string, base: string, branch: string) {
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    const head = () => git("rev-parse", "HEAD");
    return { name, dir, git, base, branch, head };
  }
  function initRepo(name: string) {
    const dir = join(s.work, name);
    if (name !== ".") mkdirSync(dir);
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", "main");
    if (name === ".") {
      // Only the fixture's product and tests belong to the root repository.
      writeFileSync(
        join(dir, ".git/info/exclude"),
        "/*\n!/contract.txt\n!/targeted-*.test.ts\n!/product.txt\n",
      );
    }
    git("config", "user.name", "Contract Fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(dir, "contract.txt"), "fixture\n");
    writeFileSync(
      join(dir, "targeted-pass.test.ts"),
      'import {expect, test} from "bun:test"; test("targeted fixture", () => expect(1).toBe(1));\n',
    );
    writeFileSync(
      join(dir, "targeted-fail.test.ts"),
      'import {expect, test} from "bun:test"; test("targeted fixture", () => expect(1).toBe(2));\n',
    );
    git("add", "--", "contract.txt", "targeted-pass.test.ts", "targeted-fail.test.ts");
    git("commit", "-m", "Initial contract");
    const base = git("rev-parse", "HEAD");
    if (name === "service") {
      git("remote", "add", "origin", bare);
      git("push", "origin", "main");
    }
    git("commit", "--allow-empty", "-m", "Set up a candidate commit");
    writeFileSync(join(dir, "product.txt"), name + " candidate");
    git("add", "--", "product.txt");
    git("commit", "-m", "Change product");
    return repoHandle(name, dir, base, "main");
  }
  type Repo = ReturnType<typeof initRepo>;
  function checkout(repo: Repo, branch: string, revision: string) {
    const dir = join(s.root, "checkout-" + branch);
    repo.git("worktree", "add", "-b", branch, dir, revision);
    return repoHandle(repo.name, dir, repo.base, branch);
  }
  function siblingClone(repo: Repo) {
    const dir = join(s.work, "sibling");
    s.git(s.work, "clone", "--branch", repo.branch, repo.dir, dir);
    return repoHandle("sibling", dir, repo.base, repo.branch);
  }
  function bump(repo: Repo, message = "Advance fixed candidate") {
    repo.git("commit", "--allow-empty", "-m", message);
    return repo.head();
  }
  /** Advance HEAD with a real causal input change for tests requiring a fresh execution. */
  function bumpProduct(repo: Repo) {
    writeFileSync(join(repo.dir, "product.txt"), "Changed fixture product");
    repo.git("add", "--", "product.txt");
    repo.git("commit", "-m", "Advance candidate with changed product");
    return repo.head();
  }
  function open(
    repo: Repo,
    id: string,
    endpoint = "local",
    attached: Repo[] = [],
    beforeFreeze?: () => void,
    depth: "targeted" | "full" = "targeted",
  ) {
    ledger(
      "open",
      "--id",
      id,
      "--title",
      id,
      "--session-id",
      "fixture-main",
      "--repo",
      repo.name,
      "--branch",
      repo.branch,
      "--worktree",
      repo.dir,
      "--base",
      repo.base,
      "--head",
      repo.head(),
      "--depth",
      depth,
      "--endpoint",
      endpoint,
    );
    const attach = (other: Repo) =>
      ledger(
        "attach",
        id,
        "--repo",
        other.name,
        "--branch",
        other.branch,
        "--base",
        other.base,
        "--head",
        other.head(),
        "--worktree",
        other.dir,
      );
    const detach = (other: Repo) => ledger("detach", id, "--repo", other.name, "--branch", other.branch);
    for (const other of attached) attach(other);
    beforeFreeze?.();
    const scope = s.privateFile(
      ".workbench/specs/" + id + (depth === "full" ? "/ssot.md" : "/scope.md"),
      "Verify and review this candidate.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    if (depth === "full") {
      s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: `确认规格 ${id}` });
      s.privateFile(`.workbench/specs/${id}/tech-spec.md`, "Keep the existing entry point.\n");
      s.privateFile(`.workbench/specs/${id}/test-spec.md`, "Verify the fixture contract.\n");
    }
    const freeze = () => ledger("freeze", id, "--lock-tests", "contract.txt").spec.freeze_seq as number;
    freeze();
    const status = () => ledger("status", "--task", id, "--json");
    const events = (): TaskEvent[] => status().events;
    const evidence = () =>
      events()
        .filter((event) => event.event_type === "EVIDENCE_CAPTURED")
        .map((event) => ({ ...event, receipt: JSON.parse(event.payload_json) }));
    let reportNumber = 0;
    function review(target = repo) {
      const report = s.privateFile(
        `.workbench/runs/${id}/review-${++reportNumber}.md`,
        "The fixture candidate meets the frozen specification.",
      );
      ledger(
        "review-record",
        id,
        "--repo",
        target.name,
        "--branch",
        target.branch,
        "--base",
        target.base,
        "--head",
        target.head(),
        "--role",
        "quality",
        "--status",
        "pass",
        "--summary",
        "Reviewed candidate",
        "--report",
        report,
        "--session-id",
        reviewSession("fixture-reviewer"),
      );
    }
    const verify = (target = repo) => call("verify", "--task", id, "--repo", target.name);
    const targeted = (target = repo, shouldFail = false) =>
      call(
        "verify",
        "--task",
        id,
        "--repo",
        target.name,
        "--kind",
        "test",
        "--",
        "bun",
        "test",
        shouldFail ? "./targeted-fail.test.ts" : "./targeted-pass.test.ts",
      );
    const close = () => call("ledger", "close", id);
    const unready = (diagnostic: RegExp) => {
      refusal(close(), diagnostic);
      expect(status().task.status).toBe("OPEN");
    };
    const amend = () => {
      ledger("amend", id, "--scope", "requirement", "--reason", "Revision of fixture specification");
      writeFileSync(
        scope,
        "Verify and review the revised contract.\n\n## Assumptions & Missing Inputs\n- NONE\n",
      );
      if (depth === "full")
        s.hook("UserPromptSubmit", { session_id: "fixture-main", prompt: `确认规格 ${id}` });
      return freeze();
    };
    return {
      id,
      repo,
      status,
      events,
      evidence,
      review,
      verify,
      targeted,
      close,
      unready,
      amend,
      attach,
      detach,
    };
  }
  const trace = () => (existsSync(stageTrace) ? readFileSync(stageTrace, "utf8").trim().split("\n") : []);
  function approve(id: string, session = "fixture-main", suffix = "") {
    return s.hook("UserPromptSubmit", {
      session_id: session,
      ...(session === "fixture-main" ? {} : { agent_id: "fixture-child-agent" }),
      prompt: "批准 " + id + suffix,
    });
  }
  return {
    s,
    configure,
    call,
    json,
    ledger,
    initRepo,
    checkout,
    siblingClone,
    open,
    bump,
    bumpProduct,
    trace,
    approve,
    failureFlag,
    bare,
  };
}
