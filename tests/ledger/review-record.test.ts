import { beforeEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { executorFixture } from "../helpers/executor";
import { reviewSession } from "../helpers/review-session";

const f = executorFixture("0.5");
const task = "native";
let base: string, head: string, report: string;
const summary = "核对交付行为";

function command(...args: string[]) {
  return f.cli("ledger", args);
}
function ok(...args: string[]) {
  const result = command(...args);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return JSON.parse(result.stdout.toString());
}
function change(text: string) {
  writeFileSync(join(f.repo, "code.txt"), text);
  f.git("commit", "-qm", text, "--", "code.txt");
  return f.git("rev-parse", "HEAD");
}
function args(role = "quality", status = "pass", from = base, to = head, reviewSummary = summary) {
  return [
    "review-record",
    task,
    "--base",
    from,
    "--head",
    to,
    "--role",
    role,
    "--status",
    status,
    ...(status === "blocked" ? ["--risk", "L2"] : []),
    "--summary",
    reviewSummary,
    "--report",
    report,
  ];
}
function events() {
  return f.ledger.getTaskEvents(task);
}
function ready(id = task) {
  return f.ledger.checkPushReadiness({
    task_id: id,
    repo: "service",
    branch: "feature",
    head_sha: head,
    checkEndpoint: true,
  });
}
function rejected(argv: string[]) {
  const history = events();
  const before = ready();
  const result = command(...argv);
  expect(result.exitCode, argv.join(" ")).not.toBe(0);
  expect(events()).toEqual(history);
  expect(ready()).toEqual(before);
}
function checks(id = task) {
  const result = f.cli("verify", ["--task", id, "--repo", "service", "--cwd", f.repo]);
  expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0);
  expect(JSON.parse(result.stdout.toString())).toMatchObject({
    ok: true,
    task_id: id,
    head,
    results: [{ stage: "check", exit_code: 0 }],
  });
}
beforeEach(() => {
  // The fixture's first commit is an ancestor outside this task's scope.
  ok("cancel", "task", "--reason", "Use a later task baseline");
  writeFileSync(
    join(f.repo, "project.test.ts"),
    `
import {expect, test} from "bun:test";
test("revision text is present", async () => expect((await Bun.file("code.txt").text()).trim()).not.toBe(""));
`,
  );
  f.git("add", "--", "project.test.ts");
  f.git("commit", "-qm", "add project verification");
  base = change("task baseline");
  head = change("first revision");
  ok(
    "open",
    "--id",
    task,
    "--title",
    task,
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--endpoint",
    "local",
    "--depth",
    "targeted",
  );
  const specs = join(f.root, ".workbench/specs", task);
  mkdirSync(specs, { recursive: true });
  writeFileSync(
    join(specs, "scope.md"),
    "Check the observable change.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  ok("freeze", task);
  const models = join(f.root, ".workbench/models.toml");
  copyFileSync(
    join(import.meta.dir, "../../templates/ship-policy.yaml"),
    join(f.root, ".workbench/ship-policy.yaml"),
  );
  appendFileSync(
    join(f.root, ".workbench/workbench.yaml"),
    stringify({
      extensions: {
        actions: { check: { purpose: "verify", argv: ["bun", "test", "./project.test.ts"] } },
        stages: { check: { action: "check" } },
        verification: { stages: ["check"] },
      },
    }),
  );
  writeFileSync(
    models,
    [
      "[tiers.deep]",
      'model = "fixture-deep"',
      'effort = "high"',
      "[tiers.standard]",
      'model = "fixture-standard"',
      'effort = "low"',
      "[tiers.mechanical]",
      'model = "fixture-mechanical"',
      'effort = "medium"',
      "[review.roles]",
      'business = "standard"',
      'quality = "deep"',
      'simplify = "standard"',
      'comments = "mechanical"',
      "",
    ].join("\n"),
  );
  report = join(f.root, "评审.md");
  writeFileSync(report, "# 结论\r\n\n覆盖固定版本。\n");
});

test("review-record persists the actual report bytes, role defaults and explicit native parameters", () => {
  const spec = f.ledger.getSpecState(task);
  const digest = createHash("sha256").update(readFileSync(report)).digest("hex");
  for (const [role, status, model, effort, session] of [
    ["business", "pass", "fixture-standard", "low"],
    ["quality", "blocked", "fixture-deep", "high"],
    ["simplify", "incomplete", "override", "medium", reviewSession("session-42")],
    ["comments", "pass", "fixture-mechanical", "medium"],
  ]) {
    const count = events().length;
    ok(
      ...args(role, status),
      ...(session ? ["--session-id", session, "--model", model, "--effort", effort] : []),
    );
    expect(events()).toHaveLength(count + 1);
    const event = events().at(-1)!;
    expect(event).toMatchObject({
      event_type: "EVIDENCE_CAPTURED",
      task_id: task,
      repo: "service",
      branch: "feature",
      sha: head,
    });
    const payload = JSON.parse(event.payload_json);
    expect(payload).toMatchObject({
      kind: "review",
      source: "subagent",
      status: status === "pass" ? "pass" : "fail",
      summary,
      meta: {
        role,
        base,
        head,
        report_status: status,
        report_sha256: digest,
        model,
        effort,
        review_task_id: task,
        review_floor_seq: spec.evidence_floor_seq.review,
        freeze_seq: spec.freeze_seq,
      },
    });
    expect(payload.meta.session_id ?? null).toBe(session ?? null);
    expect(readFileSync(resolve(f.root, payload.meta.report_path))).toEqual(readFileSync(report));
    const row = ok("reviews", task).at(-1);
    expect(row).toMatchObject({
      source: "subagent",
      kind: "review",
      summary,
      role,
      status,
      base,
      head,
      repo: "service",
      branch: "feature",
      report_sha256: digest,
      report_path: payload.meta.report_path,
      model,
      effort,
    });
    expect(row.session_id ?? null).toBe(session ?? null);
  }
});

function fixtureSession(dir: string, id: string, start: number, end?: number, parent?: string) {
  const iso = (seconds: number) => new Date(Date.UTC(2024, 0, 1) + seconds * 1_000).toISOString();
  const records = [
    {
      timestamp: iso(start - 1),
      type: "session_meta",
      payload: {
        id,
        timestamp: iso(start - 1),
        ...(parent && {
          session_id: parent,
          source: {
            subagent: { thread_spawn: { parent_thread_id: parent, agent_role: "reviewer-quality" } },
          },
        }),
      },
    },
    { timestamp: iso(start), type: "event_msg", payload: { type: "task_started", turn_id: id } },
    ...(end === undefined
      ? []
      : [{ timestamp: iso(end), type: "event_msg", payload: { type: "task_complete", turn_id: id } }]),
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, `rollout-${id}.jsonl`),
    records.map((record) => JSON.stringify(record)).join("\n") + "\n",
  );
  return end === undefined
    ? undefined
    : { started_at: iso(start), completed_at: iso(end), duration_ms: (end - start) * 1_000 };
}

test("A1 resolves the review session roots in priority order and persists reliable event times", () => {
  const id = reviewSession("known-review");
  const home = join(f.root, "home");
  const forgeHome = join(f.root, "forge-codex");
  const codexHome = join(f.root, "codex");
  const explicit = join(f.root, "explicit-sessions");
  const sources = [
    [explicit, 10, 11],
    [join(forgeHome, "archived_sessions"), 20, 22, reviewSession("parent-review")],
    [join(codexHome, "sessions"), 30, 33],
    [join(home, ".codex", "archived_sessions"), 40, 44],
  ] as const;
  const timings = sources.map(([dir, start, end, parent]) => fixtureSession(dir, id, start, end, parent));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    FORGE_CODEX_SESSIONS_DIR: explicit,
    FORGE_CODEX_HOME: forgeHome,
    CODEX_HOME: codexHome,
  };
  const precedence = ["FORGE_CODEX_SESSIONS_DIR", "FORGE_CODEX_HOME", "CODEX_HOME"] as const;
  for (const [index, timing] of timings.entries()) {
    const result = f.cli("ledger", [...args(), "--session-id", id], env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const receipt = JSON.parse(result.stdout.toString());
    const stored = events().at(-1);
    expect(receipt).toMatchObject({ seq: stored?.seq, session_id: id });
    expect(JSON.parse(receipt.payload_json).meta).toMatchObject(timing!);
    expect(JSON.parse(stored!.payload_json).meta).toMatchObject(timing!);
    const row = ok("reviews", task).at(-1);
    expect(row).toMatchObject({ seq: receipt.seq, session_id: id });
    expect(readFileSync(resolve(f.root, row.report_path))).toEqual(readFileSync(report));
    const variable = precedence[index];
    if (variable) env[variable] = undefined;
  }
});

test("R07 registers quality synthesis and the global report under separate native sessions", () => {
  const controller = reviewSession("controller");
  const business = reviewSession("global-business");
  const workers = [reviewSession("quality-lane-one"), reviewSession("quality-lane-two")];
  const round = join(f.root, ".workbench", "runs", task, "review-lanes", head, controller, "1");
  mkdirSync(round, { recursive: true });
  const reports = {
    "synthesis.md": "# Review synthesis\n\nBusiness and both quality lanes cover the pinned revision.\n",
    "lane-1.md": `# First quality candidate\n\nWorker ${workers[0]}\n`,
    "lane-2.md": `# Second quality candidate\n\nWorker ${workers[1]}\n`,
    "quality.md": `# Quality pass\n\nSynthesis: synthesis.md\nController: ${controller}\nWorkers: ${workers.join(", ")}\n`,
    "business.md": `# Business pass\n\nSynthesis: synthesis.md\nReviewer: ${business}\n`,
  };
  for (const [name, text] of Object.entries(reports)) writeFileSync(join(round, name), text);
  expect(ok("reviews", task)).toEqual([]);

  for (const [role, session, model, effort] of [
    ["quality", controller, "fixture-controller-override", "medium"],
    ["business", business, "fixture-business-override", "high"],
  ] as const) {
    report = join(round, `${role}.md`);
    ok(...args(role), "--session-id", session, "--model", model, "--effort", effort);
    const registered = ok("reviews", task).at(-1);
    expect(registered).toMatchObject({
      role,
      session_id: session,
      model,
      effort,
      repo: "service",
      branch: "feature",
      base,
      head,
      status: "pass",
      report_sha256: createHash("sha256").update(reports[`${role}.md`]).digest("hex"),
    });
    expect(readFileSync(resolve(f.root, registered.report_path), "utf8")).toBe(reports[`${role}.md`]);
    const event = events().at(-1)!;
    expect(JSON.parse(event.payload_json).meta.freeze_seq).toBe(f.ledger.getSpecState(task).freeze_seq);
  }
  expect(ok("reviews", task)).toHaveLength(2);
  for (const [name, text] of Object.entries(reports))
    expect(readFileSync(join(round, name), "utf8")).toBe(text);
});

test("A2 rejects non-UUID reviews before writing and supports offline or incomplete sessions", () => {
  const runs = join(f.root, ".workbench", "runs", task);
  const files = () => {
    try {
      return readdirSync(runs, { recursive: true }).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  };
  const history = events();
  const archived = files();
  const original = readFileSync(report);
  const invalid = command(...args(), "--session-id", "not-a-uuid");
  expect(invalid.exitCode).not.toBe(0);
  expect(invalid.stderr.toString()).toMatch(/UUID.*8-4-4-4-12/i);
  expect(events()).toEqual(history);
  expect(ok("reviews", task)).toEqual([]);
  expect(files()).toEqual(archived);
  expect(readFileSync(report)).toEqual(original);

  const missing = reviewSession("offline-review");
  const incomplete = reviewSession("incomplete-review");
  const noSessionDir = join(f.root, "empty-codex", "sessions");
  const env = { FORGE_CODEX_SESSIONS_DIR: noSessionDir };
  for (const id of [missing, incomplete]) {
    if (id === incomplete) fixtureSession(noSessionDir, id, 5);
    const result = f.cli("ledger", [...args(), "--session-id", id], env);
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    const { meta } = JSON.parse(events().at(-1)!.payload_json);
    expect(meta.session_id).toBe(id);
    expect(meta.started_at ?? null).toBeNull();
    expect(meta.completed_at ?? null).toBeNull();
    expect(meta.duration_ms ?? null).toBeNull();
    const row = ok("reviews", task).at(-1);
    expect(row.session_id).toBe(id);
    expect(readFileSync(resolve(f.root, row.report_path))).toEqual(original);
  }
});

test("review-record rejects invalid parameters and Git ranges without changing readiness or history", () => {
  ok(...args());
  checks();
  expect(ready().ready).toBe(true);
  f.git("switch", "-qc", "side", base);
  const side = change("unmerged sibling");
  f.git("switch", "-q", "feature");
  for (const invalid of [
    args("performance"),
    args("quality", "unknown"),
    args("quality", "pass", head),
    args("quality", "pass", f.head),
    args("quality", "pass", side),
    args("quality", "pass", "missing"),
    args("quality", "pass", base, "missing"),
    args("quality", "pass", base, base),
  ])
    rejected(invalid);
  for (const flag of ["--role", "--base", "--head", "--report", "--summary", "--status"]) {
    const invalid = args();
    invalid.splice(invalid.indexOf(flag), 2);
    rejected(invalid);
  }
  rejected(["record", task, "--kind", "review", "--status", "pass", "--summary", summary]);
  const original = report;
  report += ".missing";
  rejected(args());
  writeFileSync(report, "");
  rejected(args());
  report = original;
  chmodSync(report, 0);
  try {
    if (process.getuid?.() !== 0) rejected(args());
  } finally {
    chmodSync(report, 0o600);
  }
  f.git("commit", "--allow-empty", "-qm", "identical tree");
  const prior = head;
  head = f.git("rev-parse", "HEAD");
  checks();
  expect(ready().ready).toBe(false);
  expect(ok("reviews", task).at(-1)).toMatchObject({ base, head: prior });
  rejected(args("quality", "pass", base, prior));
  rejected(args("quality", "pass", prior));
  ok(...args());
}, 30_000);

test("review-record requires an open task with its specification frozen", () => {
  ok(...args("quality"));
  const oldFailure = ok(...args("comments", "blocked"));
  ok("amend", task, "--scope", "requirement", "--reason", "Update the contract");
  rejected(args());
  ok("freeze", task);
  checks();
  expect(ready().ready).toBe(false);
  expect(ready().missing.join(" ")).not.toContain(`#${oldFailure.seq}`);
  expect(ok("reviews", task)).toHaveLength(2);
  ok(...args());
  expect(ready().ready).toBe(true);
  ok("close", task, "--no-archive");
  expect(f.ledger.getTask(task)?.status).toBe("CLOSED");
  rejected(args());
}, 30_000);

test("attachment selectors must identify exactly one repository and branch", () => {
  f.git("branch", "other", head);
  ok("attach", task, "--repo", "service", "--branch", "other", "--base", base, "--head", head);
  f.git("clone", "--quiet", f.repo, join(f.root, "mirror"));
  ok("attach", task, "--repo", "mirror", "--branch", "feature", "--base", base, "--head", head);
  for (const selector of [
    [],
    ["--repo", "service"],
    ["--branch", "feature"],
    ["--repo", "missing"],
    ["--branch", "missing"],
    ["--repo", "mirror", "--branch", "other"],
  ])
    rejected([...args(), ...selector]);
  checks();
  for (const [repo, branch, selector] of [
    ["mirror", "feature", ["--repo", "mirror"]],
    ["service", "other", ["--branch", "other"]],
  ] as const) {
    ok(...args(), ...selector);
    expect(events().at(-1)).toMatchObject({ repo, branch, sha: head });
    expect(ready().ready).toBe(false);
    const foreignFailure = ok(...args("comments", "blocked"), ...selector);
    expect(ready().missing.join(" ")).not.toContain(`#${foreignFailure.seq}`);
  }
  ok(...args(), "--repo", "service", "--branch", "feature");
  expect(events().at(-1)).toMatchObject({ repo: "service", branch: "feature", sha: head });
  expect(ready().ready).toBe(true);

  const prefix = head;
  head = change("unreviewed suffix on the target branch");
  checks();
  f.git("branch", "-f", "other", head);
  f.git("-C", join(f.root, "mirror"), "pull", "--ff-only", "origin", "feature");
  for (const [repo, branch] of [
    ["mirror", "feature"],
    ["service", "other"],
  ] as const) {
    ok(...args("quality", "pass", prefix), "--repo", repo, "--branch", branch);
    const readiness = ready();
    expect(readiness.ready).toBe(false);
    expect(readiness.missing.join(" ")).toContain("quality");
    expect(readiness.missing.join(" ")).toContain(head.slice(0, 7));
  }
  ok(...args("quality", "pass", prefix), "--repo", "service", "--branch", "feature");
  expect(ready().ready).toBe(true);
}, 30_000);

test("the same repository, branch and range need a report bound to the current task", () => {
  ok(...args());
  const failure = ok(...args("comments", "blocked"));
  ok("cancel", task, "--reason", "A separate task owns the same change");
  const next = "separate-task";
  ok(
    "open",
    "--id",
    next,
    "--title",
    next,
    "--repo",
    "service",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--endpoint",
    "local",
    "--depth",
    "targeted",
  );
  mkdirSync(join(f.root, ".workbench/specs", next));
  writeFileSync(
    join(f.root, ".workbench/specs", next, "scope.md"),
    "Review this task's range.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  ok("freeze", next);
  checks(next);
  expect(ready(next).ready).toBe(false);
  expect(ready(next).missing.join(" ")).not.toContain(`#${failure.seq}`);
  expect(ok("reviews", next)).toEqual([]);
  ok("review-record", next, ...args().slice(2));
  expect(ready(next).ready).toBe(true);
});

test("native findings list every unresolved sequence by role until explicitly reassessed", () => {
  const middle = head;
  head = change("complete the change under review");
  const failedHead = head;
  ok(...args("quality", "blocked", base, head, "The parser loses empty values"));
  ok(...args("quality", "blocked", base, head, "The writer truncates values"));
  ok(...args("comments", "incomplete", base, head, "Missing public example"));
  const original = ok("reviews", task);
  expect(original).toHaveLength(3);
  const [parser, writer, example] = original.map((row: { seq: number }) => row.seq);
  const initial = { quality: [parser, writer], comments: [example] };

  function unresolved(expected: Record<string, number[]>) {
    const result = command("close", task, "--no-archive");
    expect(result.exitCode).not.toBe(0);
    expect(f.ledger.getTask(task)?.status).toBe("OPEN");
    const diagnostic = result.stdout.toString() + result.stderr.toString();
    const groups = Array.from(
      diagnostic.matchAll(/\b(quality|comments)\b([^\n]*?)(?=\b(?:quality|comments)\b|\n|$)/g),
    );
    const byRole = Object.fromEntries(
      groups.flatMap(([, role, text]) => {
        const sequences = Array.from(text.matchAll(/#(\d+)\b/g), ([, n]) => Number(n)).sort((a, b) => a - b);
        return sequences.length ? [[role, sequences]] : [];
      }),
    );
    expect(byRole, diagnostic).toEqual(expected);
  }
  checks();
  ok(...args("business"));
  unresolved(initial);
  head = change("repair parser, writer and public example");
  checks();
  ok(...args("business"));
  unresolved(initial);
  for (const [role, from, reviewSummary] of [
    ["quality", failedHead, "Checked the incremental changes"],
    ["quality", base, "Checked the entire change"],
    ["quality", failedHead, `Checked revision ${parser}`],
    ["business", base, `Reviewed #${parser}`],
    ["quality", failedHead, `Reviewed #${parser + writer + example + 1000}`],
    ["quality", middle, `Reviewed #${parser}`],
  ]) {
    ok(...args(role, "pass", from, head, reviewSummary));
    unresolved(initial);
  }

  function reassess(role: string, from: string, seq: number, description: string) {
    const reviewSummary = `Verified ${description} #${seq}`;
    report = join(f.root, `recheck-${seq}.md`);
    writeFileSync(report, reviewSummary + " against the original report.\n");
    ok(...args(role, "pass", from, head, reviewSummary));
    expect(ok("reviews", task).at(-1)).toMatchObject({
      role,
      status: "pass",
      base: from,
      head,
      summary: reviewSummary,
    });
  }
  reassess("quality", failedHead, parser, "parser repair");
  unresolved({ quality: [writer], comments: [example] });
  reassess("comments", base, example, "public example");
  unresolved({ quality: [writer] });
  reassess("quality", failedHead, writer, "writer repair");
  expect(ready().ready).toBe(true);
  ok("close", task, "--no-archive");
  expect(f.ledger.getTask(task)?.status).toBe("CLOSED");
  expect(ok("reviews", task).slice(0, original.length)).toEqual(original);
  expect(ok("verify", "--task", task).ok).toBe(true);
}, 30_000);

test("S3-02 review requires pinned SHA prefixes and reads original commits despite replacements", () => {
  const shortBase = f.git("rev-parse", "--short=4", base);
  const shortHead = f.git("rev-parse", "--short=4", head);
  expect(shortBase.length).toBeGreaterThanOrEqual(4);
  expect(shortHead.length).toBeGreaterThanOrEqual(4);
  expect(base.startsWith(shortBase)).toBe(true);
  expect(head.startsWith(shortHead)).toBe(true);
  for (const invalid of ["HEAD", "refs/heads/feature", "000", "0".repeat(40)]) {
    rejected(args("quality", "pass", base, invalid));
  }
  const alias = head.startsWith("0000000") ? "1111111" : "0000000";
  f.git("branch", alias, head);
  rejected(args("quality", "pass", base, alias));

  // Replacing the head with the base makes their trees identical for ordinary Git reads.
  f.git("replace", head, base);
  expect(f.git("rev-parse", head + "^{tree}")).toBe(f.git("rev-parse", base + "^{tree}"));
  const event = ok(...args("quality", "pass", shortBase, shortHead));
  expect(event.sha).toBe(head);
  expect(JSON.parse(event.payload_json).meta).toMatchObject({ base, head });
  expect(events().at(-1)?.sha).toBe(head);
  f.git("replace", "-d", head);
});
