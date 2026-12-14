import { expect } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import type { Sandbox } from "../helpers/sandbox";
import { childSession, parentSession } from "./parent-fixture";

export const fixtureSecret = "ghp_" + "FakeFixtureCredential0123456789";

type LedgerEntries = {
  s: Sandbox;
  call: (session: string, ...args: string[]) => { code: number | null; out: string; err: string };
  ledger: (session: string, ...args: string[]) => any;
  status: (id: string) => any;
};

export function memoryFixture({ s, call, ledger, status }: LedgerEntries) {
  const memoryPath = (id: string) => `.workbench/runs/${id}/memory.md`;
  const cache = (id: string) => readFileSync(join(s.work, memoryPath(id)));
  const query = (id: string, ...flags: string[]) => ledger(parentSession, "memory", id, "--json", ...flags);
  const removeCache = (id: string) => rmSync(join(s.work, memoryPath(id)), { force: true });
  function currentCache(id: string) {
    const result = query(id);
    expect(cache(id)).toEqual(Buffer.from(result.markdown));
    return result;
  }
  function change(id: string, session: string, events: string[], ...command: string[]) {
    const before = existsSync(join(s.work, ".workbench/ledger/ledger.sqlite"))
      ? call(session, "status", "--task", id, "--json")
      : undefined;
    const earlier = before?.code === 0 ? JSON.parse(before.out).events : [];
    const result = ledger(session, ...command);
    const after = status(id).events;
    expect(after.slice(0, earlier.length)).toEqual(earlier);
    expect(after.slice(earlier.length).map((event: { event_type: string }) => event.event_type)).toEqual(
      events,
    );
    currentCache(id);
    return result;
  }
  return { memoryPath, cache, query, removeCache, currentCache, change };
}

export function safeOutput(text: string) {
  expect(text).not.toContain(fixtureSecret);
  expect(text).not.toContain(fixtureSecret.slice(0, 10));
  expect(text).not.toContain("\uFFFD");
}

export function openChildNoRepos(f: LedgerEntries, id: string, parent: string) {
  f.ledger(
    childSession,
    "open",
    id,
    "--parent",
    parent,
    "--title",
    id,
    "--depth",
    "targeted",
    "--endpoint",
    "local",
  );
  f.s.privateFile(
    `.workbench/specs/${id}/scope.md`,
    "No repository changes.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger(childSession, "freeze", id);
  return f.ledger(
    childSession,
    "close",
    id,
    "--no-archive",
    "--force-incomplete",
    "--reason",
    "No repository mounted",
  );
}

export function configureReceipts(s: Sandbox) {
  const path = ".workbench/workbench.yaml";
  const config = parse(s.read(path));
  config.extensions.verification.required_evidence = ["fat"];
  s.privateFile(path, stringify(config));
}

export function recordReceipt(
  f: LedgerEntries,
  id: string,
  binding: { repo: string; branch: string; head: string },
  kind: "fat" | "deploy",
  summary: string,
  status = "pass",
  session = parentSession,
) {
  return f.ledger(
    session,
    "record",
    id,
    "--repo",
    binding.repo,
    "--branch",
    binding.branch,
    "--sha",
    binding.head,
    "--kind",
    kind,
    "--status",
    status,
    "--summary",
    summary,
  );
}

export function syncFixturePr(f: LedgerEntries, id: string, repo: string, branch: string, head: string) {
  const url = `https://github.com/fixture/${repo}/pull/31`;
  f.s.git(join(f.s.work, repo), "remote", "set-url", "origin", `https://github.com/fixture/${repo}.git`);
  const gh = {
    url,
    state: "OPEN",
    baseRefName: "main",
    headRefName: branch,
    headRefOid: head,
    isCrossRepository: false,
    headRepository: { name: repo },
    headRepositoryOwner: { login: "fixture" },
  };
  writeFileSync(
    join(f.s.bin, "gh"),
    `#!/usr/bin/env bun\nconsole.log(${JSON.stringify(JSON.stringify(gh))});\n`,
    { mode: 0o755 },
  );
  return f.ledger(parentSession, "pr-sync", id, "--repo", repo, "--branch", branch, "--pr", "31");
}
