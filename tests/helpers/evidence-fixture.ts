import { expect } from "bun:test";
import { parse, stringify } from "yaml";
import { success, withLifecycle } from "./lifecycle-fixture";

export type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
export type Repo = ReturnType<Fixture["initRepo"]>;
export type Task = ReturnType<Fixture["open"]>;

export const timeout = 60_000;
export const failed = /fail|失败/i;
export const missing = /missing|required|缺|尚未|未登记|待验收/i;
export const verification = /complete.*verif|requires.*verif|verif.*(?:fail|required)|完整验证|\bbaseline\b/i;
export const reason = "Fixture operator accepted the unavailable environment";

export function configure(
  f: Fixture,
  required?: unknown,
  overrides: Record<string, unknown> = {},
  repos = ["service", "sibling"],
) {
  const path = ".workbench/workbench.yaml";
  const config = parse(f.s.read(path));
  config.repos = repos;
  const verify = config.extensions.verification;
  if (required !== undefined) verify.required_evidence = required;
  else delete verify.required_evidence;
  verify.repos = overrides;
  f.s.privateFile(path, stringify(config));
}

export function withEvidence(candidate: string, run: (f: Fixture) => void) {
  withLifecycle(candidate, (f) => {
    f.configure({ passes: true, endpoint: "push" });
    configure(f, ["staging"]);
    run(f);
  });
}

export const binds = (repo: Repo) => ["--repo", repo.name, "--branch", repo.branch, "--sha", repo.head()];

export function capture(
  f: Fixture,
  id: string,
  repo: Repo,
  kind: string,
  status = "pass",
  summary = "Fixture acceptance observation",
) {
  return f.call(
    "ledger",
    "record",
    id,
    ...binds(repo),
    "--kind",
    kind,
    "--status",
    status,
    "--summary",
    summary,
  );
}

export function record(f: Fixture, t: Task, kind: string, status = "pass", target = t.repo) {
  const result = success(capture(f, t.id, target, kind, status));
  const receipt = t.evidence().find((row) => row.seq === result.seq)!;
  expect(receipt).toMatchObject({
    task_id: t.id,
    repo: target.name,
    branch: target.branch,
    sha: target.head(),
    receipt: { kind, status, source: "manual", summary: "Fixture acceptance observation" },
  });
  return receipt;
}

export function verify(f: Fixture, t: Task, repo = t.repo) {
  const before = f.trace().length;
  const result = success(t.verify(repo));
  expect(result.ok).toBe(true);
  expect(result.results).toMatchObject([
    { stage: "compile", exit_code: 0 },
    { stage: "baseline", exit_code: 0 },
    { stage: "integration", exit_code: 0 },
  ]);
  expect(f.trace().slice(before)).toEqual(["compile:0", "baseline:0", "integration:0"]);
}

/** Exercise default verification reuse after refreeze while preserving the original stage proof. */
export function verifyAfterRefreeze(f: Fixture, t: Task) {
  const prior = t.evidence().findLast((row) => row.receipt.kind === "verify")!;
  const before = f.trace();
  const result = success(t.verify());
  expect(result.ok).toBe(true);
  expect(result.results).toMatchObject(
    ["compile", "baseline", "integration"].map((stage, index) => ({
      stage,
      exit_code: 0,
      reused: true,
      duration_ms: 0,
      reused_from_seq: prior.receipt.meta.stages[index].reused_from_seq ?? prior.seq,
      reused_from_sha: t.repo.head(),
    })),
  );
  expect(f.trace()).toEqual(before);
}

export function readyCandidate(f: Fixture, t: Task, repo = t.repo) {
  t.review(repo);
  verify(f, t, repo);
}

export function readiness(f: Fixture, t: Task, repo?: Repo) {
  const result = f.call("ledger", "readiness", t.id, ...(repo ? ["--repo", repo.name] : []), "--json");
  expect(result.out, result.err).not.toBe("");
  const view = JSON.parse(result.out) as {
    task_id: string;
    freeze_seq: number;
    ready: boolean;
    missing: string[];
    bindings: { repo: string; branch: string; head: string }[];
    required_evidence: {
      repo: string;
      branch: string | null;
      head: string;
      kind: string;
      status: "missing" | "fail" | "pass" | "waived";
      receipt_seq?: number;
      receipt_status?: string;
      waiver_id?: string;
    }[];
  };
  expect(view.task_id).toBe(t.id);
  expect(result.code, result.out + result.err).toBe(view.ready ? 0 : 1);
  if (repo)
    expect(view.bindings).toContainEqual(
      expect.objectContaining({ repo: repo.name, branch: repo.branch, head: repo.head() }),
    );
  return view;
}

export function ready(f: Fixture, t: Task) {
  const view = readiness(f, t);
  expect(view, JSON.stringify(view)).toMatchObject({ ready: true, missing: [] });
  return view;
}

function tokenize(command: string) {
  return (command.match(/"[^"]*"|'[^']*'|[^\s`]+/g) ?? []).map((token) =>
    token.replace(/^(["'])(.*)\1$/, "$2"),
  );
}

function commandTokens(text: string) {
  const command = text.match(/forge ledger record[^\n`]*/);
  expect(command, text).not.toBeNull();
  return tokenize(command![0]);
}

export function assertGap(text: string, t: Task, target: Repo, kind: string, type: "missing" | "failed") {
  const diagnosis = text.split("forge ledger record", 1)[0];
  expect(diagnosis).toMatch(type === "missing" ? missing : failed);
  if (type === "missing") expect(diagnosis).not.toMatch(failed);
  const tokens = commandTokens(text);
  expect(tokens.slice(0, 4)).toEqual(["forge", "ledger", "record", t.id]);
  const binding = [...binds(target), "--kind", kind];
  for (let index = 0; index < binding.length; index += 2) {
    const flag = tokens.indexOf(binding[index]);
    expect(flag).toBeGreaterThan(3);
    expect(tokens[flag + 1]).toBe(binding[index + 1]);
  }
  return tokens.slice(1);
}

export function gaps(
  f: Fixture,
  t: Task,
  kinds: string[],
  type: "missing" | "failed" = "missing",
  repo = t.repo,
) {
  const view = readiness(f, t, repo);
  expect(view.ready, JSON.stringify(view)).toBe(kinds.length === 0);
  expect(view.missing).toHaveLength(kinds.length);
  return kinds.map((kind) => {
    const text = view.missing.find((message) => {
      const command = message.match(/forge ledger record[^\n`]*/);
      if (!command) return false;
      const tokens = tokenize(command[0]);
      return tokens[tokens.indexOf("--kind") + 1] === kind;
    });
    expect(text, view.missing.join("\n")).toBeDefined();
    return assertGap(text!, t, repo, kind, type);
  });
}

export interface EvidenceWaiver {
  waiver_id: string;
  status: string;
  task_id: string;
  repo: string;
  branch: string;
  head: string;
  freeze_seq: number;
  reason: string;
  approval_seq?: number;
}

export function listWaivers(f: Fixture, t: Task): EvidenceWaiver[] {
  return f.ledger("waiver", "list", "--task", t.id);
}

export function createWaiver(f: Fixture, t: Task, kind: string, repo = t.repo) {
  const row = f.ledger(
    "waiver",
    "create",
    "--task",
    t.id,
    "--repo",
    repo.name,
    "--evidence",
    kind,
    "--sha",
    repo.head(),
    "--reason",
    reason,
  ) as EvidenceWaiver;
  expect(row.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  expect(row).toMatchObject({
    status: "PENDING",
    task_id: t.id,
    repo: repo.name,
    branch: repo.branch,
    head: repo.head(),
    freeze_seq: t.status().spec.freeze_seq,
    reason,
  });
  return row.waiver_id;
}

export function approveWaiver(f: Fixture, t: Task, kind: string, repo = t.repo) {
  const id = createWaiver(f, t, kind, repo);
  f.approve(id);
  expectWaiver(f, t, id, "APPROVED");
  return id;
}

export function expectWaiver(f: Fixture, t: Task, id: string, status: string) {
  const row = listWaivers(f, t).find((waiver) => waiver.waiver_id === id)!;
  expect(row).toMatchObject({ status });
  return row;
}

export function showsWaiver(view: ReturnType<typeof readiness>, id: string, kind: string) {
  function matchingRow(value: unknown): boolean {
    if (Array.isArray(value)) return value.some(matchingRow);
    if (typeof value === "string") return value.includes(id) && value.includes(kind);
    if (typeof value !== "object" || value === null) return false;
    const fields = Object.values(value);
    return (fields.includes(id) && fields.includes(kind)) || fields.some(matchingRow);
  }
  expect(matchingRow(view), JSON.stringify(view)).toBe(true);
}

export function revoke(f: Fixture, id: string) {
  f.ledger("waiver", "revoke", id);
}
