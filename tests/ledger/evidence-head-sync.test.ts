import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { recordEvidence, type RecordEvidenceParams } from "../../src/ledger/evidence/evidence";
import { recordReview } from "../../src/ledger/review/review-record";
import { Ledger } from "../../src/ledger/store";
import type { EventRecord } from "../../src/ledger/base/types";
import { snapshot } from "../helpers/ledger-snapshot";
import { memoryFixture } from "./memory-fixture";
import { candidateCli, type parentFixture, parentSession, withParentFixture } from "./parent-fixture";
import { reviewSession } from "../helpers/review-session";

const id = "evidence-head-sync";
const branch = "feature/evidence-sync";
const reportBody = "Independently inspected the candidate range.\n";
const timeout = 45_000;
type Source = "review" | "verify";
type Fixture = ReturnType<typeof parentFixture>;

function setHead(f: Fixture, head: string | null) {
  using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
  db.query("UPDATE task_repos SET head_sha = ? WHERE task_id = ? AND repo = 'app'").run(head, id);
}

function setup(f: Fixture, head: "old" | "missing" = "old") {
  const config = parse(f.s.read(".workbench/workbench.yaml"));
  config.extensions.review = { required_roles: { targeted: ["quality"] } };
  f.s.privateFile(".workbench/workbench.yaml", stringify(config));
  const app = f.repo("app");
  const other = f.repo("other");
  const m = memoryFixture(f);
  app.git("switch", "-c", branch);
  const a = app.commit(branch, "first");
  other.git("switch", "-c", "feature/other");
  f.open(parentSession, id);
  f.open(parentSession, "separate-task");
  f.ledger(
    parentSession,
    "attach",
    "separate-task",
    "--repo",
    other.name,
    "--branch",
    "main",
    "--base",
    other.base,
    "--head",
    other.base,
  );
  f.ledger(parentSession, "attach", id, "--repo", "app", "--branch", branch, "--base", app.base, "--head", a);
  f.ledger(
    parentSession,
    "attach",
    id,
    "--repo",
    "other",
    "--branch",
    "feature/other",
    "--base",
    other.base,
    "--head",
    other.base,
  );
  f.s.privateFile(
    `.workbench/specs/${id}/scope.md`,
    "# Evidence binding\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  f.ledger(parentSession, "freeze", id);
  const report = f.s.privateFile(`.workbench/runs/${id}/review.md`, reportBody);
  const freeze = f.status(id).events.find((event: EventRecord) => event.event_type === "SPEC_FROZEN").seq;
  const verify = (...args: string[]) =>
    f.invoke(
      candidateCli,
      parentSession,
      ["verify", "--task", id, "--repo", app.name, "--cwd", app.dir, ...args],
      other.dir,
    );
  const review = (status = "pass", role = "quality", ...args: string[]) =>
    f.call(
      parentSession,
      "review-record",
      id,
      "--repo",
      app.name,
      "--branch",
      branch,
      "--base",
      app.base,
      "--head",
      app.branchHead(branch),
      "--role",
      role,
      "--status",
      status,
      "--summary",
      "Review candidate",
      "--session-id",
      reviewSession(`fixture-${role}`),
      "--report",
      report,
      ...args,
    );
  const historic = review("pass", "comments");
  expect(historic.code, historic.err + historic.out).toBe(0);
  const b = app.commit(branch, "second");
  if (head === "missing") setHead(f, null);
  const attached = () => f.status(id).repos.find((repo: { repo: string }) => repo.repo === app.name);
  const memoryRepo = () => m.query(id).repos.find((repo: { repo: string }) => repo.repo === app.name);
  const record = (source: Source) => (source === "review" ? review() : verify("--mode", "all"));
  return { app, other, a, b, freeze, m, verify, review, attached, memoryRepo, record };
}

function evidence(f: Fixture, event: EventRecord = f.status(id).events.at(-1)) {
  return JSON.parse(event.payload_json);
}

for (const source of ["review", "verify"] as const) {
  for (const initial of ["old", "missing"] as const) {
    test(
      `E01 ${source} starts at ${initial} head and publishes its own passing B evidence`,
      () =>
        withParentFixture((f) => {
          const x = setup(f, initial);
          const before = f.status(id);
          const unrelated = f.status("separate-task");
          const check = x.record(source);
          expect(check.code, check.err + check.out).toBe(0);
          const after = f.status(id);
          const actor = source === "review" ? "subagent" : "tool";
          expect(after.events.slice(0, before.events.length)).toEqual(before.events);
          expect(after.events.slice(before.events.length)).toMatchObject([
            {
              event_type: "EVIDENCE_CAPTURED",
              task_id: id,
              repo: "app",
              branch,
              sha: x.b,
              actor,
              prev_hash: before.task.tip_hash,
            },
          ]);
          expect(after.task.last_verified_sha).toBe(before.task.last_verified_sha);
          expect(evidence(f)).toMatchObject({
            kind: source,
            source: actor,
            status: "pass",
            meta: { freeze_seq: x.freeze },
          });
          if (source === "review") {
            expect(after.events.at(-1).session_id).toBe(reviewSession("fixture-quality"));
            expect(evidence(f).meta).toMatchObject({
              role: "quality",
              base: x.app.base,
              head: x.b,
              session_id: reviewSession("fixture-quality"),
              report_sha256: createHash("sha256").update(reportBody).digest("hex"),
            });
          } else {
            expect(JSON.parse(check.out)).toMatchObject({
              ok: true,
              head: x.b,
              results: [{ stage: "contract", exit_code: 0 }],
            });
            expect(evidence(f).meta).toMatchObject({ stages: [{ stage: "contract", exit_code: 0 }] });
          }
          const view = x.m.currentCache(id);
          const cli = f.call(parentSession, "memory", id);
          expect(cli.code, cli.err).toBe(0);
          expect(cli.out.trimEnd()).toBe(view.markdown.trimEnd());
          expect(view.markdown).toContain(x.b.slice(0, 7));
          const current = { sha: x.b, status: "pass", freshness: "fresh" };
          expect(x.memoryRepo()).toMatchObject({
            head_sha: x.b,
            ...(source === "review"
              ? {
                  reviews: expect.arrayContaining([expect.objectContaining({ role: "quality", ...current })]),
                }
              : { verification: current }),
          });
          expect(x.memoryRepo().reviews).toContainEqual(
            expect.objectContaining({
              role: "comments",
              sha: x.a,
              freshness: "stale",
              reason: "different_head",
            }),
          );
          expect(view.repos.find((repo: { repo: string }) => repo.repo === "other")).toMatchObject({
            head_sha: x.other.base,
            verification: { freshness: "missing" },
          });
          expect(x.attached().head_sha).toBe(x.b);
          expect(after.repos.find((repo: { repo: string }) => repo.repo === "other")).toEqual(
            before.repos.find((repo: { repo: string }) => repo.repo === "other"),
          );
          expect(f.status("separate-task")).toEqual(unrelated);
          const pending = f.call(parentSession, "readiness", id, "--repo", "app", "--json");
          expect(pending.code, pending.err + pending.out).toBe(1);
          const readiness = JSON.parse(pending.out);
          expect(readiness.ready).toBe(false);
          expect(JSON.stringify(readiness.missing)).toMatch(
            source === "review" ? /verify|验证/i : /review|评审/i,
          );
        }),
      timeout,
    );
  }
}

test(
  "E02 failed full verification keeps A until a new run passes at B",
  () =>
    withParentFixture((f) => {
      const x = setup(f);
      const failPath = join(f.s.root, "fail-stage");
      writeFileSync(
        join(x.app.dir, "contract.ts"),
        `if (await Bun.file(${JSON.stringify(failPath)}).exists()) process.exit(7);\n`,
      );
      x.app.git("add", "contract.ts");
      x.app.git("commit", "-m", "Controlled verification failure");
      const head = x.app.branchHead(branch);
      writeFileSync(failPath, "");
      const failed = x.verify("--mode", "all");
      expect(failed.code, failed.err + failed.out).toBe(1);
      expect(evidence(f)).toMatchObject({
        status: "fail",
        meta: { stages: [{ stage: "contract", exit_code: 7 }] },
      });
      expect(x.attached().head_sha).toBe(x.a);
      const startup = x.verify(
        "--mode",
        "all",
        "--fixture-env",
        `FORGE_FIXTURE_INPUT=${join(f.s.root, "absent")}`,
      );
      expect(startup.code, startup.out + startup.err).toBe(1);
      expect(evidence(f)).toMatchObject({ status: "fail", meta: { startup_failure: true } });
      expect(x.attached().head_sha).toBe(x.a);
      const before = f.status(id).events;
      rmSync(failPath);
      const pass = x.verify("--mode", "all");
      expect(pass.code, pass.err + pass.out).toBe(0);
      expect(x.attached().head_sha).toBe(head);
      expect(f.status(id).events.slice(0, before.length)).toEqual(before);
      expect(x.memoryRepo().verification).toMatchObject({ sha: head, status: "pass", freshness: "fresh" });
    }),
  timeout,
);

test(
  "E02 incomplete and repeated L3 blocked reviews keep A and retain the circuit breaker",
  () =>
    withParentFixture((f) => {
      const x = setup(f);
      for (const [index, status] of ["incomplete", "blocked", "blocked"].entries()) {
        const result = x.review(status, "quality", ...(status === "blocked" ? ["--risk", "L3"] : []));
        expect(result.code, result.err + result.out).toBe(0);
        expect(evidence(f)).toMatchObject({ status: "fail", meta: { report_status: status } });
        expect(x.attached().head_sha).toBe(x.a);
        if (index === 2)
          expect(JSON.parse(result.out).circuit_breaker).toMatchObject({
            triggered: true,
            consecutive_blocked: 2,
          });
      }
      const before = f.status(id).events;
      const passed = x.review();
      expect(passed.code, passed.err + passed.out).toBe(0);
      expect(x.attached().head_sha).toBe(x.b);
      expect(f.status(id).events.slice(0, before.length)).toEqual(before);
    }),
  timeout,
);

test(
  "E03 targeted and manually claimed evidence leave A, and reuse performs no write",
  () =>
    withParentFixture((f) => {
      const x = setup(f);
      const manual = f.call(
        parentSession,
        "record",
        id,
        "--repo",
        "app",
        "--branch",
        branch,
        "--sha",
        x.b,
        "--kind",
        "verify",
        "--status",
        "pass",
        "--summary",
        "source=tool, mode=all, official verification passed",
      );
      expect(manual.code, manual.err + manual.out).toBe(0);
      expect(evidence(f)).toMatchObject({ kind: "verify", source: "manual" });
      expect(x.attached().head_sha).toBe(x.a);
      const targeted = x.verify("--kind", "test", "--", "bun", "contract.ts");
      expect(targeted.code, targeted.err + targeted.out).toBe(0);
      expect(evidence(f)).toMatchObject({ kind: "test", status: "pass", meta: { mode: "targeted" } });
      expect(x.attached().head_sha).toBe(x.a);
      const full = x.verify("--mode", "all");
      expect(full.code, full.err + full.out).toBe(0);
      setHead(f, x.a);
      f.s.privateFile(x.m.memoryPath(id), "cache publication witness");
      const reused = snapshot(f.s.work);
      const result = x.verify("--mode", "all");
      expect(result.code, result.err + result.out).toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({ reused: true, head: x.b });
      expect(snapshot(f.s.work)).toEqual(reused);
      expect(x.m.cache(id).toString()).toBe("cache publication witness");
    }),
  timeout,
);

function fullReceipt(x: ReturnType<typeof setup>): RecordEvidenceParams {
  return {
    task_id: id,
    repo: "app",
    branch,
    sha: x.b,
    actor: "tool",
    source: "tool",
    kind: "verify",
    status: "pass",
    summary: "Configured verification stages",
    meta: {
      mode: "all",
      freeze_seq: x.freeze,
      review_task_id: id,
      environment: "isolated",
      policy_sha256: "a".repeat(64),
      stages: [{ stage: "contract", exit_code: 0, outcome: "executed" }],
    },
  };
}

test(
  "E04 incomplete binding or stale identity cannot advance versions at the evidence write boundary",
  () =>
    withParentFixture((f) => {
      const x = setup(f);
      const ledger = new Ledger(f.s.work);
      try {
        const receipt = fullReceipt(x);
        const invalid: [Partial<RecordEvidenceParams>, number | null][] = [
          [{ task_id: "separate-task" }, x.freeze],
          [{ repo: "fresh" }, x.freeze],
          [{ branch: "main" }, x.freeze],
          [{ sha: "f".repeat(40) }, x.freeze],
          [{ sha: x.b.slice(0, 10) }, x.freeze],
          [{ source: "manual" }, x.freeze],
          [{ meta: { ...receipt.meta, freeze_seq: x.freeze - 1 } }, x.freeze - 1],
          [{ meta: { ...receipt.meta, freeze_seq: null } }, null],
        ];
        for (const [mismatch, freezeSeq] of invalid) {
          const event = recordEvidence(ledger, { ...receipt, ...mismatch }, { kind: "verify", freezeSeq });
          expect(event).toMatchObject({
            task_id: mismatch.task_id ?? id,
            repo: mismatch.repo ?? "app",
            sha: mismatch.sha ?? x.b,
            branch: mismatch.branch ?? branch,
          });
          expect(
            ledger
              .getTaskRepos(id)
              .map((repo) => repo.head_sha)
              .sort(),
          ).toEqual([x.a, x.other.base].sort());
          expect(ledger.getTaskRepos("separate-task")).toMatchObject([{ head_sha: x.other.base }]);
        }

        // The storage key admits two distinct spellings of one canonical attachment.
        ledger.db.run(`INSERT INTO task_repos
          SELECT './app', branch, worktree, task_id, base_sha, head_sha, attached_at
          FROM task_repos WHERE repo = 'app' AND task_id = '${id}'`);
        const ambiguous = ledger.getTaskRepos(id);
        recordEvidence(ledger, receipt, { kind: "verify", freezeSeq: x.freeze });
        expect(ledger.getTaskRepos(id)).toEqual(ambiguous);
        ledger.db.run("DELETE FROM task_repos WHERE repo = './app'");
        const accepted = ledger.recordEvidence(receipt);
        expect(accepted.sha).toBe(x.b);
        expect(x.attached().head_sha).toBe(x.a);
        for (const kind of ["test", "build", "lint"]) {
          ledger.recordEvidence({ ...receipt, kind });
          expect(JSON.parse(ledger.getTask(id)!.last_verified_sha!)).toMatchObject({ app: x.b });
          expect(x.attached().head_sha).toBe(x.a);
        }
      } finally {
        ledger.closeDb();
      }
    }),
  timeout,
);

test(
  "E05 only forward evidence on the bound branch may update an existing or missing head",
  () =>
    withParentFixture((f) => {
      const x = setup(f);
      const ledger = new Ledger(f.s.work);
      try {
        const baseReceipt = fullReceipt(x);
        const write = (sha: string, kind: Source = "verify", tool_use_id?: string) =>
          recordEvidence(
            ledger,
            {
              ...baseReceipt,
              sha,
              kind,
              tool_use_id,
              ...(kind === "review"
                ? {
                    source: "subagent",
                    actor: "subagent",
                    session_id: "history-reviewer",
                    meta: {
                      role: "business",
                      base: x.app.base,
                      head: sha,
                      review_task_id: id,
                      freeze_seq: x.freeze,
                    },
                  }
                : {}),
            },
            { kind, freezeSeq: x.freeze },
          );
        const first = write(x.b, "verify", "original-evidence");
        expect(x.attached().head_sha).toBe(x.b);
        ledger.db.run(`CREATE TRIGGER forbid_same_head BEFORE UPDATE OF head_sha ON task_repos
        WHEN NEW.head_sha = OLD.head_sha BEGIN SELECT RAISE(ABORT, 'extra same-head write'); END`);
        expect(write(x.b).prev_hash).toBe(first.entry_hash);
        for (const kind of ["review", "verify"] as const) {
          expect(write(x.a, kind).sha).toBe(x.a);
          expect(x.attached().head_sha).toBe(x.b);
        }
        expect(x.memoryRepo().reviews).toContainEqual(
          expect.objectContaining({ sha: x.a, freshness: "stale", reason: "different_head" }),
        );
        expect(x.memoryRepo().verification).toMatchObject({
          sha: x.a,
          freshness: "stale",
          reason: "different_head",
        });

        x.app.git("switch", "-c", "outside", x.b);
        const outside = x.app.commit("outside", "outside-descendant");
        expect(write(outside).sha).toBe(outside);
        expect(x.attached().head_sha).toBe(x.b);

        x.app.git("switch", "-c", "fork", x.a);
        const fork = x.app.commit("fork", "rewritten-tip");
        x.app.git("branch", "-f", branch, fork);
        expect(write(fork).sha).toBe(fork);
        expect(x.attached().head_sha).toBe(x.b);
        x.app.git("branch", "-f", branch, x.b);
        const next = x.app.commit(branch, "later-verified-candidate");
        expect(write(next).sha).toBe(next);
        expect(x.attached().head_sha).toBe(next);

        // Use the original delivery ID after the attachment has advanced past that receipt.
        f.s.privateFile(x.m.memoryPath(id), "no replay publication");
        const beforeReplay = snapshot(f.s.work);
        expect(write(x.b, "verify", "original-evidence")).toEqual(first);
        expect(snapshot(f.s.work)).toEqual(beforeReplay);
        expect(x.m.cache(id).toString()).toBe("no replay publication");

        ledger.db
          .query("UPDATE task_repos SET base_sha = ?, head_sha = NULL WHERE task_id = ? AND repo = 'app'")
          .run(x.a, id);
        expect(write(x.app.base).sha).toBe(x.app.base);
        expect(x.attached().head_sha).toBeNull();
        ledger.db
          .query("UPDATE task_repos SET head_sha = ? WHERE task_id = ? AND repo = 'app'")
          .run("f".repeat(40), id);
        expect(write(next).sha).toBe(next);
        expect(x.attached().head_sha).toBe("f".repeat(40));
      } finally {
        ledger.closeDb();
      }
    }),
  timeout,
);

for (const source of ["review", "verify"] as const) {
  test(
    `E06 a failed ${source} head update rolls back the evidence and cache publication`,
    () =>
      withParentFixture((f) => {
        const x = setup(f);
        const before = f.status(id);
        const rows = snapshot(f.s.work);
        const cache = x.m.cache(id);
        using db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
        db.run(`CREATE TRIGGER fail_head_update BEFORE UPDATE OF head_sha ON task_repos
        WHEN NEW.task_id = '${id}' AND NEW.repo = 'app'
        BEGIN SELECT RAISE(ABORT, 'injected head write failure'); END`);
        const fail = x.record(source);
        expect(fail.code, fail.err + fail.out).toBe(1);
        expect(fail.err + fail.out).toContain("injected head write failure");
        expect(snapshot(f.s.work)).toEqual(rows);
        expect(x.m.cache(id)).toEqual(cache);
        db.run("DROP TRIGGER fail_head_update");
        const retry = x.record(source);
        expect(retry.code, retry.err + retry.out).toBe(0);
        expect(f.status(id).events.slice(before.events.length)).toMatchObject([
          { event_type: "EVIDENCE_CAPTURED", sha: x.b, prev_hash: before.task.tip_hash },
        ]);
        expect(x.m.currentCache(id).repos).toContainEqual(
          expect.objectContaining({ repo: "app", head_sha: x.b }),
        );
      }),
    timeout,
  );
}

test(
  "E07 durable evidence is readable without Git after cache publication fails",
  () =>
    withParentFixture((f) => {
      const x = setup(f, "missing");
      const stored = snapshot(f.s.work);
      expect(x.memoryRepo()).toMatchObject({
        head_sha: null,
        reviews: [expect.objectContaining({ sha: x.a, freshness: "stale", reason: "missing_version" })],
      });
      expect(snapshot(f.s.work)).toEqual(stored);
      const directory = dirname(join(f.s.work, x.m.memoryPath(id)));
      const marker = join(f.s.root, "unexpected-git-call");
      const cache = x.m.cache(id);
      renameSync(directory, directory + "-saved");
      writeFileSync(directory, "block cache publication");
      try {
        // Reports may live outside the task runs directory. Keep the original report readable.
        const report = f.s.privateFile(".workbench/evidence-report.md", reportBody);
        const warnings: string[] = [];
        const ledger = new Ledger(f.s.work, { onMemoryRefreshError: (stage) => warnings.push(stage) });
        try {
          recordReview(ledger, id, {
            repo: x.app.name,
            branch,
            base: x.app.base,
            head: x.b,
            role: "quality",
            status: "pass",
            summary: "Independent review",
            report,
            "session-id": reviewSession("fixture-cache-reviewer"),
          });
        } finally {
          ledger.closeDb();
        }
        expect(warnings).toEqual(["write"]);
        const git = join(f.s.bin, "git");
        writeFileSync(git, '#!/bin/sh\n: > "$UNEXPECTED_GIT_CALL"\nexit 91\n', { mode: 0o755 });
        f.s.env.UNEXPECTED_GIT_CALL = marker;
        expect(x.memoryRepo()).toMatchObject({
          head_sha: x.b,
          reviews: expect.arrayContaining([expect.objectContaining({ sha: x.b, freshness: "fresh" })]),
        });
        expect(existsSync(marker)).toBe(false);
        expect(readFileSync(join(directory + "-saved", "memory.md"))).toEqual(cache);
        rmSync(git);
      } finally {
        rmSync(directory);
        renameSync(directory + "-saved", directory);
      }
      f.ledger(parentSession, "memory", id, "--refresh", "--json");
      expect(x.m.currentCache(id).repos).toContainEqual(
        expect.objectContaining({ repo: "app", head_sha: x.b }),
      );
    }),
  timeout,
);
