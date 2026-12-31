import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import type { EventRecord } from "../../src/ledger/base/types";
import { activeMemoryTasks } from "../../src/ledger/domain-queries/hook-tasks";
import { reviewSession } from "../helpers/review-session";
import { kit, sandbox } from "../helpers/sandbox";
import { buildHookBundle } from "../hooks/installed-hook-fixture";

const setup = reviewSession("contract-setup");
const main = reviewSession("contract-main");
const interference = reviewSession("contract-interference");
const confirmSession = reviewSession("contract-confirmation");
const branch = "fix/contract";
const timeout = 120_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const build = sandbox();
let bundle: string;

beforeAll(() => {
  bundle = buildHookBundle(build);
}, timeout);
afterAll(() => build.cleanup());

function fixture(name: string) {
  const s = sandbox();
  const evidence = process.env.FORGE_COMPACT_CONTRACT_EVIDENCE;
  const path = evidence ? join(resolve(evidence), name + ".jsonl") : undefined;
  if (path) {
    mkdirSync(resolve(path, ".."), { recursive: true });
    writeFileSync(path, "");
  }
  function log(value: unknown) {
    if (!path) return;
    let line = JSON.stringify(value);
    for (const [old, replacement] of [
      [s.root, "<fixture>"],
      [realpathSync(s.root), "<fixture>"],
      [build.root, "<build>"],
      [realpathSync(build.root), "<build>"],
      [kit, "<kit>"],
      [process.execPath, "<bun>"],
    ])
      line = line.replaceAll(old, replacement);
    appendFileSync(path, line + "\n");
  }
  s.privateFile(
    ".workbench/workbench.yaml",
    stringify({
      name: "Compact contracts",
      repos: ["app", "other"],
      ledger: { enabled: true },
      guard: { protected_branches: ["main"], allow_protected_ff: ["main"] },
      extensions: {
        delivery: { endpoint: "local", stages: ["ship"] },
        verification: { environment: "isolated", stages: ["contract"] },
        stages: { contract: { action: "contract" } },
        actions: { contract: { purpose: "verify", argv: ["bun", "contract.ts"], inputs: ["contract.ts"] } },
      },
    }),
  );
  for (const name of ["models.toml", "ship-policy.yaml"])
    s.privateFile(".workbench/" + name, readFileSync(join(kit, "templates", name), "utf8"));

  function invoke(session: string, args: string[], input?: Record<string, unknown>, cwd = s.work) {
    // Sandbox constructs its own environment, excluding inherited Forge session and agent overrides.
    const result = Bun.spawnSync([process.execPath, bundle, ...args], {
      cwd,
      env: { ...s.env, CODEX_THREAD_ID: session, FORGE_KIT_ROOT: kit },
      stdin: input ? Buffer.from(JSON.stringify(input)) : undefined,
      timeout: 45_000,
    });
    const out = decoder.decode(result.stdout);
    const err = decoder.decode(result.stderr);
    log({ args, cwd, session, input, exit: result.exitCode, stdout: out, stderr: err });
    return { code: result.exitCode, out, err };
  }
  function cli(session: string, ...args: string[]) {
    const result = invoke(session, ["ledger", ...args]);
    expect(result.code, result.err + result.out).toBe(0);
    return JSON.parse(result.out);
  }
  function hook(session: string, event: string, fields: Record<string, unknown>) {
    const result = invoke(session, ["ledger-hook"], {
      cwd: s.work,
      session_id: session,
      hook_event_name: event,
      ...fields,
    });
    expect(result.code, result.err + result.out).toBe(0);
    const response = JSON.parse(result.out);
    const context =
      event === "PostCompact" ? response.systemMessage : response.hookSpecificOutput.additionalContext;
    expect(response).toEqual(
      event === "PostCompact"
        ? { systemMessage: expect.any(String) }
        : { hookSpecificOutput: { hookEventName: event, additionalContext: expect.any(String) } },
    );
    log({ event, parsedContext: context, utf8Bytes: Buffer.byteLength(context) });
    return context as string;
  }
  function events(id: string) {
    using db = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"), { readonly: true });
    const rows = db.query<EventRecord, [string]>("SELECT * FROM events WHERE task_id=? ORDER BY seq").all(id);
    log({ query: "task events in sequence", id, rows });
    return rows;
  }
  function focus(session: string) {
    using db = new Database(join(s.work, ".workbench/ledger/ledger.sqlite"), { readonly: true });
    const rows = activeMemoryTasks(db, session).map(({ task_id, session_match }) => ({
      task_id,
      session_match,
    }));
    log({ query: "activeMemoryTasks", session, rows });
    return rows.filter((row) => row.session_match).map((row) => row.task_id);
  }
  function open(id: string, repo: string, session = setup) {
    const dir = join(s.work, repo);
    mkdirSync(dir);
    const git = (...args: string[]) => s.git(dir, ...args).trim();
    git("init", "-b", "main");
    git("config", "user.name", "Contract fixture");
    git("config", "user.email", "fixture@example.invalid");
    writeFileSync(join(dir, "contract.ts"), 'console.log("Contract verified");\n');
    git("add", "--", "contract.ts");
    git("commit", "-m", "Baseline");
    const base = git("rev-parse", "HEAD");
    git("switch", "-c", branch);
    writeFileSync(join(dir, "candidate.txt"), "Candidate\n");
    git("add", "--", "candidate.txt");
    git("commit", "-m", "Candidate");
    const head = git("rev-parse", "HEAD");
    log({ repo, branch, base, head });
    cli(session, "open", id, "--title", id, "--depth", "full", "--endpoint", "local");
    cli(
      session,
      "attach",
      id,
      "--repo",
      repo,
      "--branch",
      branch,
      "--base",
      base,
      "--head",
      head,
      "--worktree",
      dir,
    );
    return { repo, dir, base, head };
  }
  function ssot(id: string, marker: string, extra = "") {
    const bytes =
      "# Contract requirements\n\n- INV-1 " +
      marker +
      "\n" +
      extra +
      "\n## Assumptions & Missing Inputs\n- NONE\n";
    s.privateFile(".workbench/specs/" + id + "/ssot.md", bytes);
    return createHash("sha256").update(bytes).digest("hex");
  }
  function confirm(id: string, session = setup) {
    return hook(session, "UserPromptSubmit", { prompt: "确认规格 " + id });
  }
  function freeze(id: string, session = setup, command = "freeze") {
    return cli(session, command, id).spec.freeze_seq as number;
  }
  function prepare(id: string, marker: string, session = setup, extra = "") {
    const hash = ssot(id, marker, extra);
    expect(confirm(id, session)).toContain("已确认规格 " + id);
    s.privateFile(".workbench/specs/" + id + "/tech-spec.md", "# Design\nUse the public interface.\n");
    s.privateFile(".workbench/specs/" + id + "/test-spec.md", "# Test\nVerify the public interface.\n");
    return { hash, freezeSeq: freeze(id, session) };
  }
  function amend(id: string, session = main) {
    return cli(
      session,
      "amend",
      id,
      "--scope",
      "requirement",
      "--reason",
      "Operator approved revised requirement",
    );
  }
  function decide(id: string, key: string, summary: string, command = "decide", ...flags: string[]) {
    return cli(main, command, id, "--key", key, "--summary", summary, ...flags);
  }
  function memory(id: string) {
    return cli(main, "memory", id, "--json");
  }
  function recover(session = main) {
    return [
      hook(session, "SessionStart", { source: "compact" }),
      hook(session, "PostCompact", { trigger: "auto" }),
    ];
  }
  function review(id: string, repo: ReturnType<typeof open>, status: string, round: number, summary: string) {
    const report = s.privateFile(
      ".workbench/runs/" + id + "/quality-" + round + ".md",
      "Independent review: " + summary + "\n",
    );
    return cli(
      main,
      "review-record",
      id,
      "--repo",
      repo.repo,
      "--branch",
      branch,
      "--base",
      repo.base,
      "--head",
      repo.head,
      "--role",
      "quality",
      "--status",
      status,
      "--summary",
      summary,
      "--report",
      report,
      "--session-id",
      reviewSession(id + "-review-" + round),
      ...(status === "blocked" ? ["--risk", "L1"] : []),
    );
  }
  function verify(id: string, repo: ReturnType<typeof open>) {
    const result = invoke(
      main,
      ["verify", "--task", id, "--repo", repo.repo, "--mode", "all"],
      undefined,
      repo.dir,
    );
    expect(result.code, result.err + result.out).toBe(0);
    expect(JSON.parse(result.out)).toMatchObject({ ok: true, head: repo.head, results: [{ exit_code: 0 }] });
  }
  return {
    s,
    log,
    invoke,
    cli,
    hook,
    events,
    focus,
    open,
    ssot,
    confirm,
    freeze,
    prepare,
    amend,
    decide,
    memory,
    recover,
    review,
    verify,
  };
}

function contract(name: string, run: (f: ReturnType<typeof fixture>) => void) {
  test(
    name,
    () => {
      const f = fixture(name.slice(0, 3));
      try {
        run(f);
        f.log({ result: "pass" });
      } catch (error) {
        f.log({ result: "fail", error: String(error) });
        throw error;
      } finally {
        f.s.cleanup();
      }
    },
    timeout,
  );
}

function added(before: EventRecord[], after: EventRecord[], type: string, session: string) {
  expect(after.slice(0, before.length)).toEqual(before);
  expect(after.slice(before.length)).toEqual([
    expect.objectContaining({ event_type: type, session_id: session }),
  ]);
  return after.at(-1)!;
}

contract("C01 session attribution and both root recovery hooks without Relay", (f) => {
  const a = "task-alpha";
  const b = "task-beta";
  f.open(a, "app");
  f.prepare(a, "Alpha invariant");
  f.open(b, "other", interference);
  f.prepare(b, "Beta invariant", interference);
  expect(f.focus(main)).toEqual([]);
  const stages = [
    ["DECISION_LOCKED", "Alpha decision", () => f.decide(a, "alpha", "Alpha decision")],
    ["SPEC_AMENDED", "AMENDED", () => f.amend(a)],
    [
      "SPEC_CONFIRMED",
      "SSOT confirmed",
      () => {
        f.ssot(a, "Alpha revised invariant");
        expect(f.confirm(a, main)).toContain("已确认规格 " + a);
      },
    ],
    ["SPEC_FROZEN", "Alpha revised invariant", () => f.freeze(a, main)],
  ] as const;
  for (const [event, marker, run] of stages) {
    const before = f.events(a);
    run();
    const after = f.events(a);
    expect(added(before, after, event, main).task_id).toBe(a);
    expect(f.focus(main)).toEqual([a]);
    for (const context of f.recover()) {
      expect(context).toContain("# Task " + a);
      expect(context).toContain(marker);
      expect(context).not.toContain("# Task " + b);
      expect(context).not.toContain("Beta invariant");
    }
    expect(f.events(a)).toEqual(after);
  }
  const before = f.events(a);
  f.decide(a, "alias", "Alias original", "decision");
  const original = added(before, f.events(a), "DECISION_LOCKED", main);
  f.decide(a, "alias", "Alias replacement", "decision", "--supersedes", String(original.seq));
  const superseded = f.events(a);
  added([...before, original], superseded, "DECISION_SUPERSEDED", main);
  f.freeze(a, main, "spec-freeze");
  const final = f.events(a);
  added(superseded, final, "SPEC_FROZEN", main);
  expect(final).toContainEqual(original);
  expect([...final, ...f.events(b)].some((event) => event.event_type === "SESSION_RELAY_RECORDED")).toBe(
    false,
  );
});

contract("C02 stale Relay priority and compact UTF-8 budget", (f) => {
  const id = "task-relay";
  const repo = f.open(id, "app");
  const initial = f.prepare(id, "Old invariant");
  const fields = {
    summary: "OLD_SUMMARY",
    next: "OLD_NEXT",
    completed: ["OLD_COMPLETE"],
    remaining: ["OLD_REMAIN"],
    risk: ["OLD_RISK " + "旧风险".repeat(100)],
  };
  f.cli(
    main,
    "relay",
    id,
    "--summary",
    fields.summary,
    "--next",
    fields.next,
    "--completed",
    fields.completed[0],
    "--remaining",
    fields.remaining[0],
    "--risk",
    fields.risk[0],
  );
  const baseline = f.memory(id);
  expect(baseline.relay).toMatchObject({ ...fields, stale: false, stale_reasons: [] });
  expect(baseline.markdown).toContain(fields.summary);
  expect(baseline.markdown).toContain(fields.next);
  const original = f.events(id).find((event) => event.event_type === "SESSION_RELAY_RECORDED")!;
  f.amend(id);
  const hash = f.ssot(id, "Current core invariant", "- INV-2 " + "规格细节".repeat(350));
  expect(f.confirm(id, main)).toContain("已确认规格");
  const confirmed = f.events(id).at(-1)!;
  const frozen = f.freeze(id, main);
  expect(frozen).toBeGreaterThan(initial.freezeSeq);
  f.decide(id, "old", "SUPERSEDED_SUMMARY");
  const old = f.events(id).at(-1)!;
  for (let n = 1; n <= 8; n++) {
    f.decide(
      id,
      "d" + n,
      "Decision number " + n + (n >= 2 && n <= 4 ? " " + "中文细节".repeat(600) : ""),
      "decide",
      ...(n === 1 ? ["--supersedes", String(old.seq)] : []),
    );
  }
  f.cli(main, "blocker", id, "open", "--id", "B-CORE", "--summary", "Current blocker");
  f.review(id, repo, "pass", 1, "Current independent review " + "证据".repeat(300));
  f.verify(id, repo);
  f.s.privateFile("AGENTS.local.md", "Local contract guidance");
  const snapshot = f.events(id);
  const memory = f.memory(id);
  expect(memory.relay).toMatchObject({ ...fields, stale: true, freeze_seq: initial.freezeSeq });
  expect(memory.relay.stale_reasons.join(" ")).toMatch(/freeze/i);
  for (const type of [
    "SPEC_AMENDED",
    "SPEC_FROZEN",
    "SPEC_CONFIRMED",
    "DECISION_LOCKED",
    "DECISION_SUPERSEDED",
  ])
    expect(memory.relay.stale_reasons.join(" ")).toContain(type);
  expect(memory.relay).toMatchObject({
    ...baseline.relay,
    stale: true,
    stale_reasons: memory.relay.stale_reasons,
  });
  expect(Buffer.byteLength(snapshot.map((event) => event.payload_json).join("\n"))).toBeGreaterThan(4500);
  expect(f.memory(id).relay).toEqual(memory.relay);
  expect(snapshot).toContainEqual(original);
  const sections = [
    "Specification",
    "Repositories",
    "Blockers",
    "Decisions",
    "Session Relay",
    "Evidence details",
  ];
  const positions = sections.map((section) => memory.markdown.indexOf("## " + section));
  expect(positions[0]).toBeGreaterThanOrEqual(0);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  expect(new Set(positions).size).toBe(sections.length);
  const sequences = memory.decisions.map((decision: { seq: number }) => decision.seq);
  expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
  expect(memory.markdown).not.toContain("SUPERSEDED_SUMMARY");
  const markdownDecisions = Array.from(
    String(memory.markdown).matchAll(/^- d(\d+) · Decision number \d+/gm),
    (match) => Number(match[1]),
  );
  expect(markdownDecisions).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
  function stale(context: string) {
    const relay =
      context
        .split("## Session Relay")[1]
        ?.split(/\n\n|\n## /)[0]
        ?.trim() ?? "";
    expect(relay).toContain("[STALE]");
    expect(relay.split("\n").filter(Boolean).length).toBeLessThanOrEqual(2);
    for (const marker of ["OLD_SUMMARY", "OLD_NEXT", "OLD_COMPLETE", "OLD_REMAIN", "OLD_RISK"])
      expect(context).not.toContain(marker);
  }
  stale(memory.markdown);
  const [start, post] = f.recover();
  expect(Buffer.byteLength(start)).toBeLessThanOrEqual(4500);
  expect(start).not.toContain("\uFFFD");
  expect(start).toMatch(/break.glass|应急/i);
  expect(start).toMatch(/rule|规则/i);
  expect(start).toMatch(/Local contract guidance|AGENTS\.local\.md/i);
  for (const context of [start, post]) {
    expect(context).toContain("# Task " + id);
    stale(context);
    for (const marker of [
      "freeze #" + frozen,
      "SSOT confirmed #" + confirmed.seq,
      "Current core invariant",
      repo.head.slice(0, 8),
      "quality",
      "Verify",
      "Current blocker",
    ])
      expect(context).toContain(marker);
    const indexes = [8, 7, 6].map((n) => context.indexOf("- d" + n + " · Decision number " + n + "\n"));
    expect(indexes[0]).toBeGreaterThanOrEqual(0);
    expect(indexes).toEqual([...indexes].sort((a, b) => a - b));
    expect(new Set(indexes).size).toBe(3);
  }
  expect(start).toMatch(/omitt|shorten|省略|…/i);
  expect(memory.spec.ssot_confirmed_sha256).toBe(hash);
  expect(f.events(id)).toEqual(snapshot);
});

contract("C03 operator reconfirms changed frozen SSOT through UserPromptSubmit", (f) => {
  const id = "task-confirm";
  f.open(id, "app");
  const initial = f.prepare(id, "Initial contract");
  const history = f.events(id);
  const originalConfirmation = history.find((event) => event.event_type === "SPEC_CONFIRMED")!;
  expect(JSON.parse(originalConfirmation.payload_json).doc_sha256).toBe(initial.hash);
  f.amend(id);
  const hash = f.ssot(id, "Changed contract");
  expect(hash).not.toBe(initial.hash);
  const before = f.events(id);
  expect(f.confirm(id, confirmSession)).toContain("已确认规格 " + id);
  const after = f.events(id);
  const confirmed = added(before, after, "SPEC_CONFIRMED", confirmSession);
  expect(confirmed.actor).toBe("human");
  expect(JSON.parse(confirmed.payload_json).doc_sha256).toBe(hash);
  expect(after.slice(0, history.length)).toEqual(history);
  const projection = { ssot_confirmed_seq: confirmed.seq, ssot_confirmed_sha256: hash };
  function verifyProjection() {
    expect(f.cli(main, "status", "--task", id, "--json").spec).toMatchObject(projection);
    const memory = f.memory(id);
    expect(memory.spec).toMatchObject(projection);
    expect(memory.markdown).toContain("SSOT confirmed #" + confirmed.seq);
  }
  verifyProjection();
  expect(f.freeze(id, main)).toBeGreaterThan(initial.freezeSeq);
  verifyProjection();
  const frozen = f.events(id);
  expect(frozen.filter((event) => event.event_type === "SPEC_CONFIRMED")).toEqual([
    originalConfirmation,
    confirmed,
  ]);
  expect(frozen.filter((event) => event.event_type === "SPEC_FROZEN")).toHaveLength(2);
  expect(f.confirm(id, confirmSession)).toContain("未生效");
  expect(f.events(id)).toEqual(frozen);
});

contract("C04 operator resumes a convergence breaker and new failures count independently", (f) => {
  const id = "task-breaker";
  const repo = f.open(id, "app");
  f.prepare(id, "Breaker contract");
  for (let round = 1; round <= 3; round++) {
    const receipt = f.review(id, repo, "blocked", round, "Repair remains necessary");
    if (round < 3) expect(receipt.circuit_breaker?.triggered).not.toBe(true);
    else
      expect(receipt.circuit_breaker).toMatchObject({
        triggered: true,
        reason: "convergence_stalled",
        consecutive_blocked: 3,
      });
  }
  const before = f.events(id);
  const reason = "Operator approved another repair round";
  const args = [
    "review-resume",
    id,
    "--repo",
    repo.repo,
    "--branch",
    branch,
    "--role",
    "quality",
    "--reason",
    reason,
    "--json",
  ];
  const receipt = f.cli(main, ...args);
  const after = f.events(id);
  const resumed = added(before, after, "REVIEW_BREAKER_RESUMED", main);
  const payload = JSON.parse(resumed.payload_json);
  expect(resumed).toMatchObject({ task_id: id, repo: repo.repo, branch });
  expect(payload).toMatchObject({ role: "quality", reason, previous_consecutive_blocked: 3 });
  expect(payload.resumed_after_seq).toBe(
    before.filter((event) => event.event_type === "EVIDENCE_CAPTURED" && event.actor === "subagent").at(-1)
      ?.seq,
  );
  expect(receipt).toEqual(resumed);
  const readiness = f.invoke(main, ["ledger", "readiness", id, "--json"]);
  expect(readiness.code).toBe(1);
  expect(JSON.parse(readiness.out)).toMatchObject({
    ready: false,
    review_waivers: [],
    missing: expect.arrayContaining([expect.stringMatching(/latest review failed.*quality/i)]),
  });
  const repeated = f.invoke(main, ["ledger", ...args]);
  expect(repeated.code).not.toBe(0);
  expect(repeated.err + repeated.out).toMatch(/review|blocked|reset|resume/i);
  expect(f.events(id)).toEqual(after);
  for (let round = 4; round <= 6; round++) {
    const result = f.review(id, repo, "blocked", round, "Repair remains necessary");
    if (round < 6) expect(result.circuit_breaker?.triggered).not.toBe(true);
    else
      expect(result.circuit_breaker).toMatchObject({
        triggered: true,
        reason: "convergence_stalled",
        consecutive_blocked: 3,
      });
  }
  expect(f.events(id).slice(0, after.length)).toEqual(after);
});
