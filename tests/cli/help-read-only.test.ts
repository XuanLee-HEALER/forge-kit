import { expect, test } from "bun:test";
import { lstatSync, mkdirSync, readdirSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { snapshot } from "../helpers/ledger-snapshot";
import { bootstrap, sandbox, type Sandbox } from "../helpers/sandbox";

const topLevel = [
  "init",
  "add-repo",
  "sync",
  "doctor",
  "apply",
  "rt",
  "instance",
  "verify",
  "ship",
  "ledger",
  "waiver",
  "git",
  "dbcred",
  "cmdfmt",
  "ledger-hook",
  "guard",
];
const ledger = [
  "open",
  "list",
  "show",
  "absorb",
  "attach",
  "detach",
  "reopen",
  "set-endpoint",
  "retarget",
  "freeze",
  "spec-freeze",
  "amend",
  "spec-status",
  "decide",
  "decision",
  "blocker",
  "record",
  "reviews",
  "pr-sync",
  "review-record",
  "review-resume",
  "exempt",
  "status",
  "readiness",
  "waiver",
  "query",
  "fast-track",
  "handoff",
  "resume",
  "release",
  "stats",
  "tip",
  "verify-tip",
  "verify",
  "close",
  "archive",
  "cost",
  "cancel",
  "prune",
  "runbook",
];
// Take the inventory from the supported CLI, so an omitted registration cannot shrink the test matrix.
const commands = [
  ...topLevel.map((name) => [name]),
  ...Object.entries({
    apply: ["check", "status"],
    rt: ["list", "status", "changes", "logs", "query", "metrics"],
    instance: ["list", "contract", "show", "run"],
    ship: ["evaluate", "run"],
    ledger,
    "ledger fast-track": ["prepare", "status", "revoke"],
    "ledger release": ["create", "status", "verify", "runbook", "observe", "complete", "cancel"],
    "ledger runbook": ["create", "show", "list", "complete", "revoke"],
    "ledger waiver": ["create", "list", "revoke"],
    waiver: ["create", "list", "revoke"],
    git: ["status", "sweep", "git"],
  }).flatMap(([parent, children]) => children.map((child) => [...parent.split(" "), child])),
];
const critical = [
  ["init"],
  ["add-repo"],
  ["sync"],
  ["instance", "contract"],
  ["ledger"],
  ["ledger", "runbook", "create"],
  ["ledger", "review-resume"],
  ["ledger", "decision"],
  ["ledger", "spec-freeze"],
  ["verify"],
  ["guard"],
  ["ledger-hook"],
  ["cmdfmt"],
  ["dbcred"],
];

function help(s: Sandbox, entry: string, command: string[], flag = "--help") {
  const args = [...command, flag];
  const result = s.run([entry, ...args]);
  const context = `${args.join(" ")}\n${result.out}${result.err}`;
  expect(result.code, context).toBe(0);
  expect(result.err, context).toBe("");
  const usage = result.out.match(/^Usage:[ \t]*(?:\n[ \t]*)?(.*)$/m)?.[1];
  const displayed = command.join(" ");
  const name =
    displayed === "git git" || displayed === "git status"
      ? String.raw`git (?:status(?:\|git)?|git)`
      : displayed
          .replace(/^ledger (?:freeze|spec-freeze)$/, "ledger (?:freeze(?:\\|spec-freeze)?|spec-freeze)")
          .replace(/^ledger (?:decide|decision)$/, "ledger (?:decide(?:\\|decision)?|decision)");
  expect(usage ?? "", context).toMatch(new RegExp(`^forge ${name}(?:\\s|$)`));
  expect(result.out, context).toContain("--help");
  const fields: Record<string, string[]> = {
    "ledger freeze": ["ssot.md", "scope.md", "Assumptions & Missing Inputs", "OPEN"],
    "ledger review-record": ["--risk", "L1|L2|L3", "blocked", "circuit_breaker"],
    "ledger review-resume": ["--reason", "--repo", "--branch", "--role", "--json"],
    "ledger waiver create": ["--review", "--stage", "--evidence", "--revisit", "rw-"],
    "ledger waiver revoke": ["--reason"],
    "ledger readiness": ["rw-", "HEAD"],
  };
  for (const field of fields[displayed] ?? []) expect(result.out, context).toContain(field);
}

function tree(root: string) {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .sort()
    .map((path) => {
      const full = join(root, path);
      const stat = lstatSync(full);
      const value = stat.isSymbolicLink() ? readlinkSync(full) : stat.isFile() ? digest(full) : null;
      return [path, stat.mode, value];
    });
}

test("all public subcommand help is local to the command and read-only outside a workbench", () => {
  const s = sandbox();
  try {
    s.privateFile("marker.txt", "ordinary directory\n");
    const before = tree(s.work);
    for (const command of commands) help(s, bootstrap, command);
    for (const command of critical) help(s, bootstrap, command, "-h");
    for (const args of [
      ["apply", "--repo", "--help"],
      ["apply", "check", "--repo", "-h"],
    ]) {
      const result = s.run([bootstrap, ...args]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("Usage: forge apply");
    }
    expect(tree(s.work)).toEqual(before);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("installed help leaves projections, config, and ledger unchanged even during interrupted sync", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    s.ok([candidate, "init", s.work]);
    s.ok([
      s.forge,
      "ledger",
      "open",
      "--id",
      "help-fixture",
      "--title",
      "Help fixture",
      "--endpoint",
      "investigation",
      "--depth",
      "targeted",
    ]);
    const ledger = snapshot(s.work);
    const before = tree(s.work);
    for (const command of critical) help(s, s.forge, command);
    expect(tree(s.work)).toEqual(before);
    expect(snapshot(s.work)).toEqual(ledger);

    mkdirSync(join(s.work, ".workbench/sync-journal"));
    s.privateFile(".workbench/sync-journal/operations.json", "interrupted fixture\n");
    const interrupted = tree(s.work);
    for (const command of critical) help(s, s.forge, command);
    expect(tree(s.work)).toEqual(interrupted);
    expect(snapshot(s.work)).toEqual(ledger);
  } finally {
    s.cleanup();
  }
}, 60_000);
