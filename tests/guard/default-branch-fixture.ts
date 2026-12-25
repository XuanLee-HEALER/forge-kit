import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { candidateCli, childSession, type parentFixture, parentSession } from "../ledger/parent-fixture";

type Fixture = ReturnType<typeof parentFixture>;
export type Repo = ReturnType<Fixture["repo"]>;

export type Reply = {
  delay?: number;
  exit?: number;
  stdout?: string;
  stderr?: string;
};

/** Record complete argv for transport-related calls; pass other Git commands through directly. */
export function recordGit(f: Fixture, replies: Record<string, Reply> = {}) {
  const { bin, root, env } = f.s;
  const executable = join(bin, "git");
  const realGit = Bun.which("git", { PATH: env.PATH });
  if (!realGit) throw new Error("Fixture Git executable not found");
  const probe = join(root, "git-probes.ts");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  const log = join(root, "git-probes.jsonl");
  const config = join(root, "git-probes-config.json");
  writeFileSync(config, JSON.stringify(replies));
  // Avoid a Bun startup for each local Git command, especially the local proof and
  // ledger setup calls that precede the remote query in the timed transaction.
  writeFileSync(
    executable,
    `#!/bin/sh
for arg do
  case "$arg" in
    push|fetch|pull|ls-remote|set-head) exec bun ${quote(probe)} "$@" ;;
  esac
done
exec ${quote(realGit)} "$@"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    probe,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const argv = process.argv.slice(2);
const query = argv.indexOf("ls-remote");
const isDefault = query >= 0 && argv.includes("--symref") && argv.at(-1) === "HEAD";
const target = isDefault ? argv.at(-2) : undefined;
const realGit = ${JSON.stringify(realGit)};
const named = target && /^[a-zA-Z0-9._-]+$/.test(target)
  ? Bun.spawnSync([realGit, ...argv.slice(0, query), "remote", "get-url", target])
  : undefined;
const destination = named?.exitCode === 0 ? named.stdout.toString().trim() : target;
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, destination, started: Date.now() }) + "\\n");
const replies = JSON.parse(readFileSync(${JSON.stringify(config)}, "utf8"));
if (isDefault) {
  const reply = replies[destination] ?? replies["*"];
  if (reply) {
    if (reply.delay) await Bun.sleep(reply.delay);
    if (reply.stdout) process.stdout.write(reply.stdout);
    if (reply.stderr) process.stderr.write(reply.stderr);
    process.exit(reply.exit ?? 0);
  }
}
const result = Bun.spawnSync([realGit, ...argv], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
process.exit(result.exitCode ?? 1);
`,
    { mode: 0o755 },
  );
  const records = (): { argv: string[]; destination?: string; started: number }[] =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line))
      : [];
  const calls = () => records().map(({ argv }) => argv);
  const remoteCalls = () => calls().filter((argv) => argv.includes("ls-remote"));
  const defaultCalls = () =>
    remoteCalls().filter((argv) => argv.includes("--symref") && argv.at(-1) === "HEAD");
  return {
    calls,
    remoteCalls,
    defaultCalls,
    defaultStarted: () =>
      records()
        .filter(({ destination }) => destination)
        .map(({ started }) => started),
    defaultDestinations: () => records().flatMap(({ destination }) => (destination ? [destination] : [])),
    reset: () => writeFileSync(log, ""),
    replies: (next: Record<string, Reply>) => writeFileSync(config, JSON.stringify(next)),
    expectLocal() {
      expect(remoteCalls()).toEqual([]);
      expect(
        calls().filter((argv) =>
          argv.some((arg) => ["push", "fetch", "pull", "ls-remote", "set-head"].includes(arg)),
        ),
      ).toEqual([]);
    },
  };
}

export function guard(f: Fixture, app: Repo, command: string, cwd = app.dir) {
  const started = performance.now();
  const result = Bun.spawnSync([process.execPath, candidateCli, "guard"], {
    cwd: app.dir,
    env: f.s.env,
    stdin: Buffer.from(
      JSON.stringify({
        cwd,
        hook_event_name: "PreToolUse",
        session_id: childSession,
        tool_name: "Bash",
        tool_input: { command },
      }),
    ),
    timeout: 12_000,
  });
  const elapsed = performance.now() - started;
  const out = result.stdout.toString().trim();
  const err = result.stderr.toString();
  expect(result.exitCode, out + err).toBe(0);
  const decision = out ? JSON.parse(out).hookSpecificOutput : undefined;
  return { decision, elapsed, text: out + err };
}

export function deny(result: ReturnType<typeof guard>, reason: RegExp) {
  expect(result.decision?.permissionDecision, result.text).toBe("deny");
  const message = result.decision?.permissionDecisionReason as string;
  expect(message, result.text).toMatch(reason);
  return message;
}

export const protectedTarget = (branch: string) =>
  new RegExp(
    `(?:受保护|不能.*主分支|protected).*${branch}|${branch}.*(?:受保护|不能.*主分支|protected)`,
    "i",
  );
export const failedDefault =
  /(?:默认分支.*(?:失败|超时)|(?:resolve|resolution|determine|timed out|failed).*default branch)/i;
export const failedFat = /fat/;
export const fetchRef = (name: string, branch: string) => `refs/remotes/${name}/${branch}`;
export const branchRef = (branch: string) => `refs/heads/${branch}`;

export function openOn(f: Fixture, app: Repo, branch: string, id = "child") {
  return f.open(childSession, id, "push", "--parent", "parent", ...mountArgs(app, branch));
}

export const mountArgs = (app: Repo, branch: string) => [
  "--repo",
  app.name,
  "--branch",
  branch,
  "--base",
  app.base,
];

export function prepareChild(f: Fixture, remoteDefault = "trunk") {
  f.config.extensions.delivery.endpoint = "push";
  f.config.guard.allow_protected_ff = [];
  f.config.guard.protected_branches = [];
  f.configure();
  const app = f.repo("app", remoteDefault);
  app.git("branch", "fat", app.base);
  app.commit("fat", "short-progress");
  f.open(parentSession, "parent");
  openOn(f, app, "fat");
  return app;
}

export function gitState(f: Fixture, app: Repo) {
  return {
    local: app.git("show-ref"),
    branch: app.git("symbolic-ref", "HEAD"),
    status: app.git("status", "--porcelain"),
    remote: f.s.git(app.bare, "show-ref"),
  };
}
