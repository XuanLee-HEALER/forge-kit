import { expect } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { reviewSession } from "../helpers/review-session";
import { cli, type RexFixture } from "./fixture";

export const mainSession = reviewSession("rex-operator");

export function setupWorkbench(f: RexFixture) {
  f.ok("init", f.work);
  const path = ".workbench/workbench.yaml";
  const config = parse(f.read(path));
  f.privateFile(
    path,
    stringify({
      ...config,
      name: "fixture-workbench",
      repos: ["service"],
      extensions: {
        delivery: { endpoint: "pr" },
        verification: { stages: ["check"], required_evidence: ["staging"] },
        stages: { check: { action: "check" } },
        actions: { check: { purpose: "verify", argv: ["true"] } },
      },
    }),
  );
  f.env.FORGE_SESSION_ID = mainSession;
}

export function prompt(f: RexFixture, text: string, extra: Record<string, unknown> = {}) {
  const result = Bun.spawnSync([process.execPath, cli, "ledger-hook"], {
    cwd: f.work,
    env: f.env,
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: mainSession,
        cwd: f.work,
        prompt: text,
        ...extra,
      }),
    ),
    timeout: 15_000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

export function openSpec(f: RexFixture, id: string) {
  f.ok("ledger", "open", "--id", id, "--title", `Spec ${id}`, "--depth", "full", "--endpoint", "local");
  return f.privateFile(
    `.workbench/specs/${id}/ssot.md`,
    "Original fixture commitment.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
}

export function approvalFixture(f: RexFixture, call: (...args: string[]) => string = f.ok) {
  setupWorkbench(f);
  const json = (...args: string[]) => JSON.parse(call(...args));
  const repo = join(f.work, "service");
  mkdirSync(repo);
  const git = (...args: string[]) => f.git(repo, ...args).trim();
  git("init", "-b", "feature");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  f.privateFile("service/main.txt", "original\n");
  git("add", "--", "main.txt");
  git("commit", "-m", "Baseline");
  const base = git("rev-parse", "HEAD");
  f.privateFile("service/main.txt", "updated\n");
  git("commit", "-am", "Change");
  const head = git("rev-parse", "HEAD");
  const task = "fixture-delivery";
  json(
    "ledger",
    "open",
    "--id",
    task,
    "--title",
    "Delivery",
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--endpoint",
    "pr",
    "--depth",
    "targeted",
  );
  f.privateFile(
    `.workbench/specs/${task}/scope.md`,
    "Fixture delivery requirements.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  json("ledger", "freeze", task);
  const report = f.privateFile(`.workbench/runs/${task}/review.md`, "Fixture review concern\n");
  const review = json(
    "ledger",
    "review-record",
    task,
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--role",
    "quality",
    "--status",
    "blocked",
    "--risk",
    "L3",
    "--summary",
    "Fixture review concern",
    "--report",
    report,
    "--session-id",
    reviewSession("fixture-reviewer"),
  );
  const rw = json(
    "ledger",
    "waiver",
    "create",
    "--task",
    task,
    "--repo",
    "service",
    "--review",
    String(review.seq),
    "--reason",
    "Accept fixture impact",
    "--revisit",
    "If fixture impact changes",
  ).waiver_id as string;
  const bw = json(
    "ledger",
    "waiver",
    "create",
    "--task",
    task,
    "--repo",
    "service",
    "--sha",
    head,
    "--evidence",
    "staging",
    "--reason",
    "Fixture unavailable",
  ).waiver_id as string;
  const runbook = (id: string) =>
    json(
      "ledger",
      "runbook",
      "create",
      "--id",
      id,
      "--title",
      "Fixture tag",
      "--tag",
      `service:fixture-v1:${head}`,
    ).runbook_id as string;
  const fastTrack = () =>
    json("ledger", "fast-track", "prepare", task, "--to", "pr", "--paths", "main.txt").envelope_id as string;
  const prepareBreakGlass = () => {
    f.ok("guard", "break-glass", "prepare", "--reason", "Synthetic fixture outage");
    return json("guard", "break-glass", "status", "--json").current.break_glass_id as string;
  };
  const existingSpec = "fixture-spec";
  const ssotPath = openSpec(f, existingSpec);
  return {
    ...f,
    json,
    task,
    repo,
    git,
    head,
    rw,
    bw,
    runbook,
    fastTrack,
    prepareBreakGlass,
    existingSpec,
    ssotPath,
    readSSOT: () => readFileSync(ssotPath, "utf8"),
  };
}
