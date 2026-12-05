import { expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { readiness, ready, type Fixture, type Repo, type Task } from "./v073-evidence";
import { success } from "./v070-lifecycle";

export const timeout = 60_000;

const configPath = ".workbench/workbench.yaml";

const reason = "The observed fixture failures can be accepted temporarily";

export function fixture(f: Fixture) {
  f.configure({ endpoint: "push" });
  const input = join(f.s.root, "stage-input.json");
  const invocations = join(f.s.root, "stage-invocations.log");
  const program = `
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
    const { output, code, terminate } = JSON.parse(readFileSync(${JSON.stringify(input)}, "utf8"));
    appendFileSync(${JSON.stringify(invocations)}, "stage executed\\n");
    writeFileSync(1, Buffer.from(output, "base64"));
    if (terminate) process.kill(process.pid, "SIGTERM");
    else process.exit(code);
  `;
  const original = parse(f.s.read(configPath));
  function configure(
    change: {
      stage?: string;
      policy?: boolean;
      environment?: string;
      command?: string[];
      serviceOnly?: boolean;
      parser?: { argv: string[]; cwd?: string; inputs?: string[]; purpose?: string } | "missing";
    } = {},
  ) {
    const config = structuredClone(original);
    config.extensions.actions.baseline.argv = change.command ?? [
      "bun",
      "-e",
      program + (change.policy ? "\n// policy changed" : ""),
    ];
    if (change.environment) config.extensions.verification.environment = change.environment;
    if (change.stage) {
      config.extensions.stages[change.stage] = config.extensions.stages.baseline;
      config.extensions.verification.stages = ["compile", change.stage, "integration"];
    }
    if (change.serviceOnly) config.extensions.verification.repos = { sibling: { stages: ["compile"] } };
    if (change.parser) {
      config.extensions.stages[change.stage ?? "baseline"].failure_parser = "parse-baseline";
      if (change.parser !== "missing")
        config.extensions.actions["parse-baseline"] = { purpose: "parse", ...change.parser };
    }
    f.s.privateFile(configPath, stringify(config));
  }
  configure();
  function output(output: string | Buffer, code = 19, terminate = false) {
    writeFileSync(input, JSON.stringify({ output: Buffer.from(output).toString("base64"), code, terminate }));
  }
  const runs = () => readFileSync(invocations, "utf8").trim().split("\n").length;
  return { configure, output, runs };
}

export function create(f: Fixture, task: Task, repo = task.repo, stage = "baseline", extra: string[] = []) {
  return f.call(
    "ledger",
    "waiver",
    "create",
    "--task",
    task.id,
    "--repo",
    repo.name,
    "--sha",
    repo.head(),
    "--stage",
    stage,
    "--reason",
    reason,
    ...extra,
  );
}

export function listed(f: Fixture, task: Task) {
  return f.ledger("waiver", "list", "--task", task.id) as {
    waiver_id: string;
    status: string;
    approval_seq?: number;
    failure_fingerprint?: unknown;
  }[];
}

export function approve(f: Fixture, task: Task, repo = task.repo, stage = "baseline") {
  const created = success(create(f, task, repo, stage));
  expect(created.waiver_id).toMatch(/^bw-\d{4}-[0-9a-f]{4}$/);
  expect(created).toMatchObject({
    status: "PENDING",
    repo: repo.name,
    branch: repo.branch,
    head: repo.head(),
    freeze_seq: task.status().spec.freeze_seq,
  });
  f.approve(created.waiver_id);
  expect(listed(f, task)).toContainEqual(
    expect.objectContaining({
      status: "APPROVED",
      waiver_id: created.waiver_id,
      approval_seq: expect.any(Number),
    }),
  );
  return created.waiver_id as string;
}

export function targeted(task: Task, repo = task.repo) {
  expect(success(task.targeted(repo)).ok).toBe(true);
  const receipt = task.evidence().at(-1)!;
  expect(receipt).toMatchObject({
    repo: repo.name,
    branch: repo.branch,
    sha: repo.head(),
    receipt: {
      kind: "test",
      source: "tool",
      status: "pass",
      meta: { freeze_seq: task.status().spec.freeze_seq },
    },
  });
  return receipt;
}

export function full(
  task: Task,
  {
    repo = task.repo,
    stage = "baseline",
    exit = 19,
    waiver,
  }: {
    repo?: Repo;
    stage?: string;
    exit?: number;
    waiver?: string;
  } = {},
) {
  const passed = !!waiver || exit === 0;
  const before = task.evidence().at(-1)?.seq ?? 0;
  const run = task.verify(repo);
  expect(run.code, run.out + run.err).toBe(passed ? 0 : 1);
  expect(run.out, run.err).not.toBe("");
  const summary = JSON.parse(run.out);
  expect(summary).toMatchObject({ ok: passed, head: repo.head() });
  expect(summary.reused).not.toBe(true);
  const receipt = task
    .evidence()
    .filter((event) => event.repo === repo.name && event.receipt.kind === "verify")
    .at(-1)!;
  expect(receipt.seq).toBeGreaterThan(before);
  expect(receipt).toMatchObject({
    sha: repo.head(),
    branch: repo.branch,
    receipt: {
      status: passed ? "pass" : "fail",
      meta: { freeze_seq: task.status().spec.freeze_seq },
    },
  });
  const expected = { stage, exit_code: exit, ...(waiver ? { waiver_id: waiver } : {}) };
  for (const rows of [summary.results, receipt.receipt.meta.stages]) {
    expect(rows.find((item: { stage: string }) => item.stage === stage)).toMatchObject(expected);
    const ids = rows.flatMap((item: { waiver_id?: string }) => (item.waiver_id ? [item.waiver_id] : []));
    expect(ids).toEqual(waiver ? [waiver] : []);
  }
  if (passed)
    expect(receipt.receipt.meta.stages.at(-1)).toMatchObject({ stage: "integration", exit_code: 0 });
  return receipt.receipt.meta.stages.find((item: { stage: string }) => item.stage === stage);
}

export function blocked(f: Fixture, task: Task, repo = task.repo, waiver?: string) {
  const result = readiness(f, task, repo);
  expect(result.ready, JSON.stringify(result)).toBe(false);
  expect(result.missing.join("\n")).toMatch(/verif|完整验证|验证|targeted|baseline/i);
  if (waiver) expect(JSON.stringify(result)).not.toContain(waiver);
  return result;
}

export const protocol = (failures: unknown[]) => JSON.stringify({ version: 1, failures });
