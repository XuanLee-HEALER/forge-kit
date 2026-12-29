import { expect, spyOn, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import * as batches from "../../src/ledger/archive/files";
import { costReport } from "../../src/ledger/cost/cost";
import { withLedgerPublicationLock } from "../../src/ledger/base/publication-lock";
import { row, withAudit, type auditFixture } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { ledgerDbPath } from "../../src/ledger/base/types";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";

const warning = "Turn boundaries are incomplete";
const usage = input(19);
const finalAnswer = "turn completed with a fixture answer";
const secret = "fixture-turn-seal-secret";

type Audit = ReturnType<typeof auditFixture>;

function fixture(
  f: Audit,
  id: string,
  options: {
    noTrace?: boolean;
    open?: boolean;
    damaged?: boolean;
    explicit?: boolean;
    session?: string;
  } = {},
) {
  const session = options.session ?? reviewSession(id);
  f.open(id, options.explicit ? [] : ["--session-id", session]);
  const file = f.put(session, [
    row(2, "event_msg", { type: "task_started", turn_id: "work" }),
    context(3, "work"),
    event(4, "work", usage, undefined, "fixture-request"),
    ...(options.damaged ? ["{ damaged fixture row"] : []),
  ]);
  if (options.explicit) {
    f.json("close", id, "--no-archive");
    f.json("archive", id, "--session", session);
  } else if (options.open) f.json("archive", id);
  else {
    const result = f.run("close", id);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out).task.status).toBe("CLOSED");
    expect(result.err).toMatch(/Later reads or a Hook can seal.*after the turn ends/);
    expect(result.err).toContain("forge ledger archive " + id);
    if (options.noTrace) f.json("archive", id, "--no-trace");
  }
  const summary = f.summary(id);
  expect(summary.archive_status).toBe("partial");
  expect(summary.warnings).toContain(warning);
  return {
    session,
    append(event: object) {
      appendFileSync(file, JSON.stringify(event) + "\n");
    },
    end() {
      const end = complete(8, "work", 2);
      this.append({
        ...end,
        payload: { ...end.payload, last_agent_message: finalAnswer + "\nAuthorization: Bearer " + secret },
      });
    },
  };
}

// Both bytes and inode witness publication even on file systems with coarse timestamps.
function witness(f: Audit, id: string) {
  return { inode: statSync(f.path(id, "summary.json")).ino, content: f.read(id, "summary.json") };
}

function completeArchive(f: Audit, id: string) {
  expect(f.summary(id)).toMatchObject({ archive_status: "complete", warnings: [], usage });
}

test(
  "B02/B03/B04 cost refreshes once after the true end and preserves no-trace and ledger state",
  () =>
    withAudit((f) => {
      for (const noTrace of [false, true]) {
        const id = noTrace ? "without-trace" : "with-trace";
        const capture = fixture(f, id, { noTrace });
        const before = witness(f, id);
        const ledger = snapshot(f.s.work);
        expect(f.json("cost", id, "--json")).toMatchObject({
          usage,
          rollup: { parent: { audit_status: "partial" } },
        });
        expect(witness(f, id)).toEqual(before);
        capture.append(
          row(6, "response_item", {
            type: "function_call_output",
            call_id: "unmatched",
            output: "fixture tool output",
          }),
        );
        f.json("cost", id, "--json");
        expect(witness(f, id)).toEqual(before);
        capture.end();
        expect(witness(f, id)).toEqual(before);
        expect(f.json("cost", id, "--json")).toMatchObject({
          usage,
          rollup: { parent: { audit_status: "complete" } },
        });
        completeArchive(f, id);
        expect(snapshot(f.s.work)).toEqual(ledger);
        expect(existsSync(f.path(id, "trace.jsonl"))).toBe(!noTrace);
        if (!noTrace) {
          expect(f.read(id, "trace.jsonl")).toContain(finalAnswer);
          expect(f.read(id, "trace.jsonl")).not.toContain(secret);
        }
        const sealed = witness(f, id);
        expect(sealed.inode).not.toBe(before.inode);
        f.json("cost", id, "--json");
        expect(witness(f, id)).toEqual(sealed);
      }
    }),
  30_000,
);

test(
  "B02 cost skips ineligible archives and keeps independent rollout warnings",
  () =>
    withAudit((f) => {
      const id = "independent-warning";
      fixture(f, id, { damaged: true }).end();
      const warnings: string[] = f.summary(id).warnings;
      expect(warnings.length).toBeGreaterThan(1);
      f.json("cost", id, "--json");
      expect(f.summary(id).archive_status).toBe("partial");
      expect(f.summary(id).warnings).not.toContain(warning);
      expect(f.summary(id).warnings).toContainEqual(expect.stringMatching(/invalid JSONL/));

      const open = "still-open";
      fixture(f, open, { open: true }).end();
      const unchanged = witness(f, open);
      f.json("cost", open, "--json");
      expect(witness(f, open)).toEqual(unchanged);

      const missing = "without-summary";
      fixture(f, missing).end();
      rmSync(f.path(missing, "summary.json"));
      f.json("cost", missing, "--json");
      expect(existsSync(f.path(missing, "summary.json"))).toBe(false);

      const unrelated = "different-warning";
      fixture(f, unrelated).end();
      const summary = f.summary(unrelated);
      writeFileSync(
        f.path(unrelated, "summary.json"),
        JSON.stringify({ ...summary, warnings: ["fixture gap"] }),
      );
      const other = witness(f, unrelated);
      f.json("cost", unrelated, "--json");
      expect(witness(f, unrelated)).toEqual(other);

      const unsafe = "unsafe-archive";
      fixture(f, unsafe).end();
      const outside = join(f.s.work, "outside-audit");
      renameSync(f.path(unsafe), outside);
      const outsideSummary = join(outside, "summary.json");
      const bytes = readFileSync(outsideSummary);
      const before = statSync(outsideSummary).ino;
      symlinkSync(outside, f.path(unsafe));
      f.json("cost", unsafe, "--json");
      expect(readFileSync(outsideSummary)).toEqual(bytes);
      expect(statSync(outsideSummary).ino).toBe(before);
    }),
  30_000,
);

test(
  "B04/B06 a busy publication lock leaves cost readable and a later trigger seals",
  () =>
    withAudit((f) => {
      const id = "publisher-busy";
      fixture(f, id).end();
      const before = witness(f, id);
      withLedgerPublicationLock(ledgerDbPath(f.s.work), () => {
        expect(f.json("cost", id, "--json")).toMatchObject({
          usage,
          rollup: { parent: { audit_status: "partial" } },
        });
        expect(witness(f, id)).toEqual(before);
      });
      f.json("cost", id, "--json");
      completeArchive(f, id);
    }),
  30_000,
);

test(
  "B03 a publication that finishes while an older draft waits remains the visible generation",
  () =>
    withAudit((f) => {
      const id = "stale-draft";
      fixture(f, id).end();
      const before = witness(f, id);
      const traceBefore = f.read(id, "trace.jsonl");
      const prepare = batches.prepareAuditDraft;
      const env = process.env.FORGE_CODEX_SESSIONS_DIR;
      process.env.FORGE_CODEX_SESSIONS_DIR = f.s.env.FORGE_CODEX_SESSIONS_DIR;
      let winning: ReturnType<typeof witness> | undefined;
      let winningTrace: string | undefined;
      const publication = spyOn(batches, "prepareAuditDraft").mockImplementation((...args) => {
        const draft = prepare(...args);
        // The first reader has consumed the rollout and prepared a complete
        // draft. Keep it waiting until a separate CLI publisher wins.
        expect(witness(f, id)).toEqual(before);
        expect(f.read(id, "trace.jsonl")).toBe(traceBefore);
        f.json("archive", id);
        completeArchive(f, id);
        winning = witness(f, id);
        winningTrace = f.read(id, "trace.jsonl");
        return draft;
      });
      try {
        expect(costReport(f.s.work, id, undefined).usage).toMatchObject(usage);
        expect(publication).toHaveBeenCalledTimes(1);
        if (!winning || winningTrace === undefined) throw new Error("Competing publication did not run");
        expect(witness(f, id)).toEqual(winning);
        expect(f.read(id, "trace.jsonl")).toBe(winningTrace);
      } finally {
        publication.mockRestore();
        if (env === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
        else process.env.FORGE_CODEX_SESSIONS_DIR = env;
      }
    }),
  30_000,
);

test(
  "B04 a rollout append during refresh keeps the prior archive until a stable read",
  () =>
    withAudit((f) => {
      const id = "rollout-mutation";
      const capture = fixture(f, id);
      capture.end();
      const before = witness(f, id);
      const trace = f.read(id, "trace.jsonl");
      const prepare = batches.prepareAuditDraft;
      const env = process.env.FORGE_CODEX_SESSIONS_DIR;
      process.env.FORGE_CODEX_SESSIONS_DIR = f.s.env.FORGE_CODEX_SESSIONS_DIR;
      const publication = spyOn(batches, "prepareAuditDraft").mockImplementation((...args) => {
        const draft = prepare(...args);
        capture.append(
          row(9, "response_item", {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "later fixture observation" }],
          }),
        );
        return draft;
      });
      try {
        expect(costReport(f.s.work, id, undefined)).toMatchObject({
          usage,
          rollup: { parent: { audit_status: "partial" } },
        });
        expect(publication).toHaveBeenCalledTimes(1);
        expect(witness(f, id)).toEqual(before);
        expect(f.read(id, "trace.jsonl")).toBe(trace);
      } finally {
        publication.mockRestore();
        if (env === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
        else process.env.FORGE_CODEX_SESSIONS_DIR = env;
      }
      f.json("cost", id, "--json");
      completeArchive(f, id);
      expect(f.read(id, "trace.jsonl")).toContain("later fixture observation");
    }),
  30_000,
);

test.skipIf(process.getuid?.() === 0)(
  "B04 unwritable audit storage returns a partial cost until repaired",
  () =>
    withAudit((f) => {
      const id = "read-only-audit";
      fixture(f, id).end();
      const before = witness(f, id);
      const auditRoot = join(f.path(id), "..");
      chmodSync(auditRoot, 0o500);
      try {
        expect(f.json("cost", id, "--json")).toMatchObject({
          usage,
          rollup: { parent: { audit_status: "partial" } },
        });
        expect(witness(f, id)).toEqual(before);
      } finally {
        chmodSync(auditRoot, 0o700);
      }
      f.json("cost", id, "--json");
      completeArchive(f, id);
    }),
  30_000,
);

test(
  "B01 archive publication failure leaves close intact and can be recovered by manual archive",
  () =>
    withAudit((f) => {
      const id = "unwritable-archive";
      const session = reviewSession(id);
      f.open(id, ["--session-id", session]);
      f.put(session, [
        row(2, "event_msg", { type: "task_started", turn_id: "work" }),
        context(3, "work"),
        event(4, "work", usage, undefined, "fixture-request"),
        complete(8, "work", 2),
      ]);
      mkdirSync(f.path(id), { recursive: true, mode: 0o700 });
      writeFileSync(f.path(id, "summary.json"), "fixture publication conflict");
      chmodSync(f.path(id, "summary.json"), 0o444);
      const failure = f.run("close", id);
      expect(JSON.parse(failure.out).task.status).toBe("CLOSED");
      expect(failure.err).toMatch(/Audit archive failed.*CLOSED/);
      expect(f.status(id).task.status).toBe("CLOSED");
      rmSync(f.path(id), { recursive: true });
      f.json("archive", id);
      expect(f.summary(id)).toMatchObject({ archive_status: "complete", warnings: [] });
    }),
  30_000,
);

function invokeHook(f: Audit, hook: "UserPromptSubmit" | "SessionStart", session: string) {
  const result = Bun.spawnSync([f.s.forge, "ledger-hook"], {
    cwd: f.s.work,
    env: f.s.env,
    stdin: Buffer.from(
      JSON.stringify({
        cwd: f.s.work,
        hook_event_name: hook,
        session_id: session,
        ...(hook === "SessionStart" ? { source: "startup" } : { prompt: "fixture prompt" }),
      }),
    ),
    timeout: 4000,
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return result.stdout.toString();
}

for (const hook of ["UserPromptSubmit", "SessionStart"] as const) {
  test(
    `B05 ${hook} seals only matching terminal archives and keeps its output`,
    () =>
      withAudit((f) => {
        const id = "hook-selected";
        const selected = fixture(f, id, { explicit: hook === "SessionStart" });
        const other = "hook-unrelated";
        fixture(f, other).end();
        const before = witness(f, other);
        const invoke = () => invokeHook(f, hook, selected.session);
        const baseline = invoke();
        const selectedBefore = witness(f, id);
        const poisoned = `{"warnings":["${warning}"],"payload":"${secret}"`;
        writeFileSync(f.path(id, "summary.json"), poisoned);
        expect(invoke()).toBe(baseline);
        expect(f.read(id, "summary.json")).toBe(poisoned);
        const diagnostic = f.s.read(".workbench/ledger/hook-errors.log");
        expect(diagnostic).toContain("Session audit refresh failed");
        expect(diagnostic).not.toContain(secret);
        writeFileSync(f.path(id, "summary.json"), selectedBefore.content);
        selected.end();
        expect(invoke()).toBe(baseline);
        completeArchive(f, id);
        expect(witness(f, other)).toEqual(before);
      }),
    30_000,
  );
}

test(
  "B05 one Hook invocation limits the work across terminal archives for a shared session",
  () =>
    withAudit((f) => {
      const session = reviewSession("many-candidates");
      const ids = Array.from({ length: 10 }, (_, index) => "candidate-" + index);
      const captures = ids.map((id) => fixture(f, id, { session }));
      const baseline = invokeHook(f, "UserPromptSubmit", session);
      const before = ids.map((id) => witness(f, id));
      captures.at(-1)?.end();
      const start = performance.now();
      expect(invokeHook(f, "UserPromptSubmit", session)).toBe(baseline);
      expect(performance.now() - start).toBeLessThan(2000);
      const changed = ids.filter((id, index) => witness(f, id).inode !== before[index].inode);
      expect(changed.length).toBeGreaterThan(0);
      expect(changed.length).toBeLessThan(ids.length);
      for (const id of changed) expect(f.summary(id).warnings).not.toContain(warning);
    }),
  30_000,
);

for (const field of ["status", "tip_hash"] as const) {
  test(
    `A06 publication rechecks terminal ledger ${field} after preparing the draft`,
    () =>
      withAudit((f) => {
        const id = "ledger-changed-before-publication";
        fixture(f, id).end();
        const before = witness(f, id);
        const trace = f.read(id, "trace.jsonl");
        const prepare = batches.prepareAuditDraft;
        const original = process.env.FORGE_CODEX_SESSIONS_DIR;
        process.env.FORGE_CODEX_SESSIONS_DIR = f.s.env.FORGE_CODEX_SESSIONS_DIR;
        const publication = spyOn(batches, "prepareAuditDraft").mockImplementation((...args) => {
          const draft = prepare(...args);
          f.db((db) => {
            const query =
              field === "status"
                ? "UPDATE tasks SET status = 'OPEN' WHERE task_id = ?"
                : "UPDATE tasks SET tip_hash = 'fixture-new-tip' WHERE task_id = ?";
            db.query(query).run(id);
          });
          return draft;
        });
        try {
          expect(costReport(f.s.work, id, undefined)).toMatchObject({
            usage,
            rollup: { parent: { audit_status: "partial" } },
          });
          expect(publication).toHaveBeenCalledTimes(1);
          expect(witness(f, id)).toEqual(before);
          expect(f.read(id, "trace.jsonl")).toBe(trace);
        } finally {
          publication.mockRestore();
          if (original === undefined) delete process.env.FORGE_CODEX_SESSIONS_DIR;
          else process.env.FORGE_CODEX_SESSIONS_DIR = original;
        }
      }),
    30_000,
  );
}
