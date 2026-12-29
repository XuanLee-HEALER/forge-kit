import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { stringify } from "yaml";
import { computeEntryHash, type EventRecord } from "../../src/ledger/base/types";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import { success } from "../helpers/lifecycle-fixture";
import { protocol } from "../helpers/verification-waiver";
import {
  approveAbsorbWaiver,
  type AbsorbFixture,
  type AbsorbRepo,
  child,
  childSession,
  parent,
  parentSession,
  withAbsorbFixture,
} from "./absorb-fixture";
import { useHistoricalReceipt } from "./absorb-receipt-fixture";

const timeout = 45_000;
type Environment = "worktree" | "isolated";
type Payload = Record<string, any>;

function history(
  f: AbsorbFixture,
  id: string,
  seq: number,
  revise: (payload: Payload, event: EventRecord) => void,
) {
  // Some intentionally incomplete historical states cannot be written by the current public entry point.
  const first = f.status(id).events.find((event) => event.seq === seq);
  expect(first).toBeDefined();
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
  try {
    db.transaction(() => {
      const trigger = db
        .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='trg_events_no_update'")
        .get()!;
      db.run("DROP TRIGGER trg_events_no_update");
      const events = db
        .query<EventRecord, [string, number]>("SELECT * FROM events WHERE task_id=? AND seq>=? ORDER BY seq")
        .all(id, seq);
      let prev = first!.prev_hash;
      for (const event of events) {
        event.prev_hash = prev;
        if (event.seq === seq) {
          const payload = JSON.parse(event.payload_json);
          revise(payload, event);
          event.payload_json = JSON.stringify(payload);
        }
        prev = computeEntryHash(event);
        db.run(
          "UPDATE events SET payload_json=?, actor=?, repo=?, sha=?, prev_hash=?, entry_hash=? WHERE task_id=? AND seq=?",
          [event.payload_json, event.actor, event.repo, event.sha, event.prev_hash, prev, id, event.seq],
        );
      }
      db.run("UPDATE tasks SET tip_hash=? WHERE task_id=?", [prev, id]);
      db.run(trigger.sql);
    })();
  } finally {
    db.close();
  }
  expect(f.ledger(parentSession, "verify", "--task", id, "--json")).toMatchObject({ ok: true });
}

function verificationConfig(
  f: AbsorbFixture,
  environment: Environment,
  verification: Record<string, unknown> = {},
) {
  f.config.extensions.verification.environment = environment === "isolated" ? "worktree" : "isolated";
  f.s.privateFile(
    ".workbench/workbench.yaml",
    stringify({
      ...f.config,
      extensions: {
        ...f.config.extensions,
        verification: {
          ...f.config.extensions.verification,
          repos: { app: { environment, stages: ["check", "alternate"], ...verification } },
        },
      },
    }),
  );
}

function prepare(f: AbsorbFixture, includeTargeted = false, includeSibling = true) {
  const app = f.repo("app");
  const stable = includeSibling ? f.repo("stable") : undefined;
  f.task(parentSession, parent);
  for (const repo of stable ? [app, stable] : [app]) {
    const tip = repo.startParent();
    f.attach("parent", repo, repo.base, tip);
  }
  f.freeze(parentSession, parent);
  f.review("parent", app, app.base, app.head());
  if (stable) {
    f.review("parent", stable, stable.base, stable.head());
    f.verify("parent", stable);
  }
  const stableBefore = stable && f.readiness(stable.name);
  f.task(childSession, child, "--parent", parent);
  app.startChild(app.base);
  // Independently commit equivalent bytes so the same-tree merge has no shared post-P0 commit.
  writeFileSync(join(app.childDir, "parent.txt"), readFileSync(join(app.dir, "parent.txt")));
  app.short("add", "--", "parent.txt");
  app.short("commit", "-m", "Independent child change matching parent content");
  expect(app.ancestor(app.head(), app.childHead())).toBe(false);
  app.childCommit("child.txt", "Reviewed addition");
  if (includeTargeted) {
    app.childCommit(
      "targeted.test.ts",
      'import { test, expect } from "bun:test"; test("fixture targeted witness", () => expect(true).toBe(true));',
    );
  }
  const head = app.childHead();
  f.attach("child", app, app.base, head);
  f.freeze(childSession, child);
  f.review("child", app, app.base, head);
  return { app, stable, stableBefore, head };
}

function runVerify(f: AbsorbFixture, app: AbsorbRepo, side: "parent" | "child", ...options: string[]) {
  return f.call(
    side === "parent" ? parentSession : childSession,
    "verify",
    "--task",
    side === "parent" ? parent : child,
    "--repo",
    app.name,
    "--cwd",
    side === "parent" ? app.dir : app.childDir,
    ...options,
  );
}

function receipt(f: AbsorbFixture, id = child, kind = "verify") {
  const ev = f
    .status(id)
    .events.findLast(
      (row) =>
        row.event_type === "EVIDENCE_CAPTURED" &&
        row.repo === "app" &&
        JSON.parse(row.payload_json).kind === kind,
    );
  expect(ev).toBeDefined();
  return { ...ev!, payload: JSON.parse(ev!.payload_json) };
}

for (const [configured, executed] of [
  ["worktree", "worktree"],
  ["worktree", "isolated"],
  ["isolated", "isolated"],
] as const) {
  test(
    `V01 accepts repo ${configured} policy with ${executed} execution at a same-tree merge`,
    async () => {
      await withAbsorbFixture((f) => {
        verificationConfig(f, configured);
        const { app, stable, stableBefore, head } = prepare(f);
        const summary = success(
          runVerify(f, app, "child", ...(executed === "isolated" ? ["--isolated"] : [])),
        );
        expect(summary).toMatchObject({
          ok: true,
          head,
          results: [
            { stage: "check", exit_code: 0 },
            { stage: "alternate", exit_code: 0 },
          ],
        });
        const close = f.closeChild();
        const witness = receipt(f);
        expect(witness).toMatchObject({ sha: head, actor: "tool" });
        expect(witness.payload).toMatchObject({
          source: "tool",
          status: "pass",
          meta: { environment: executed },
        });
        expect(f.status(child).task).toMatchObject({ verification_depth: "targeted" });
        app.merge("--no-ff");
        const merged = app.head();
        expect(merged).not.toBe(head);
        expect(app.ancestor(head, merged)).toBe(true);
        expect(app.tree(merged)).toBe(app.tree(head));
        const config = resolveInstance(f.s.work);
        const childPolicy = verificationPolicy(f.s.work, app.name, head, config, executed, app.childDir);
        const parentPolicy = verificationPolicy(f.s.work, app.name, merged, config, executed, app.dir);
        expect(childPolicy).toBe(witness.payload.meta.policy_sha256);
        expect(parentPolicy).toBe(childPolicy);
        expect(f.absorb()).toMatchObject({
          close_seq: close.seq,
          close_hash: close.entry_hash,
          results: [
            {
              repo: app.name,
              child_head: head,
              new_head: merged,
              verification: {
                inherited: true,
                policy_sha256: parentPolicy,
                source: {
                  seq: witness.seq,
                  entry_hash: witness.entry_hash,
                },
              },
            },
          ],
        });
        expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
        expect(stableBefore).toMatchObject({ ready: true, missing: [] });
        expect(f.readiness(stable!.name)).toEqual(stableBefore!);
      });
    },
    timeout,
  );
}

for (const defect of [
  "environment",
  "reordered",
  "truncated",
  "empty",
  "manual",
  "policy",
  "older-sha",
  "below-floor",
  "only-after-close",
] as const) {
  test(
    `V02 rejects ${defect} verification while accepting the merge and using the repo-specific retry hint`,
    async () => {
      await withAbsorbFixture((f) => {
        const isolated = ["environment", "manual", "older-sha", "below-floor"].includes(defect);
        verificationConfig(f, isolated && defect !== "environment" ? "isolated" : "worktree");
        const { app, head } = prepare(f, false, false);
        success(runVerify(f, app, "child"));
        const close = f.closeChild();
        const witness = receipt(f);
        if (defect === "environment") verificationConfig(f, "isolated");
        else
          history(f, child, defect === "below-floor" ? close.seq : witness.seq, (payload, event) => {
            switch (defect) {
              case "reordered":
                payload.meta.stages.reverse();
                break;
              case "truncated":
                payload.meta.stages.pop();
                break;
              case "empty":
                payload.meta.stages = [];
                break;
              case "manual":
                payload.source = "manual";
                event.actor = "manual";
                break;
              case "policy":
                payload.meta.policy_sha256 = "0".repeat(64);
                break;
              case "older-sha":
                event.sha = app.git("rev-parse", `${head}^`);
                break;
              case "below-floor":
                payload.evidence_floor_seq.test = witness.seq + 1;
                break;
              case "only-after-close":
                payload.status = "info";
                break;
            }
          });
        if (defect === "only-after-close") {
          const row = { ...witness, seq: close.seq + 1, prev_hash: f.event("TASK_CLOSED", child).entry_hash };
          row.entry_hash = computeEntryHash(row);
          const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
          try {
            db.run(
              `INSERT INTO events (task_id,seq,ts,event_type,actor,session_id,repo,branch,sha,payload_json,prev_hash,entry_hash)
             VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
              [
                row.task_id,
                row.seq,
                row.ts,
                row.event_type,
                row.actor,
                row.session_id,
                row.repo,
                row.branch,
                row.sha,
                row.payload_json,
                row.prev_hash,
                row.entry_hash,
              ],
            );
            db.run("UPDATE tasks SET tip_hash=? WHERE task_id=?", [row.entry_hash, child]);
          } finally {
            db.close();
          }
          expect(f.ledger(childSession, "verify", "--task", child, "--json")).toMatchObject({ ok: true });
          expect(receipt(f)).toMatchObject({ seq: close.seq + 1, payload: { status: "pass" } });
        }
        app.merge("--no-ff");
        const result = f.absorb().results[0];
        expect(result).toMatchObject({
          new_head: app.head(),
          child_head: head,
          verification: { inherited: false },
        });
        const command = `forge verify --task ${parent} --repo ${app.name}${isolated ? " --isolated" : ""}`;
        expect(result.next_steps).toContain(command);
        expect(f.readiness(app.name)).toMatchObject({
          ready: false,
          missing: expect.arrayContaining([expect.stringMatching(/Missing completed verification/i)]),
        });
        expect(success(f.call(parentSession, ...command.split(" ").slice(1)))).toMatchObject({
          ok: true,
          head: app.head(),
        });
        expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
      });
    },
    timeout,
  );
}

for (const startup of [false, true]) {
  test(
    `V02 a newer formal ${startup ? "startup" : "stage"} failure blocks reuse of an older pass`,
    async () => {
      await withAbsorbFixture((f) => {
        const flag = join(f.s.root, "fail-verification");
        const path = f.s.privateFile(
          "verification/alternate.ts",
          `if (await Bun.file(${JSON.stringify(flag)}).exists()) process.exit(19);\n`,
        );
        // An instance action can be unavailable at startup without changing the tracked checkout.
        Object.assign(f.config.extensions.actions.alternate, {
          cwd: "verification",
          argv: ["bun", "./alternate.ts"],
          inputs: ["alternate.ts"],
        });
        verificationConfig(f, "isolated");
        const { app, head } = prepare(f, false, false);
        success(runVerify(f, app, "child"));
        const original = receipt(f);
        if (startup) renameSync(path, path + ".saved");
        else writeFileSync(flag, "");
        try {
          const failed = runVerify(f, app, "child", "--offline", "--replace");
          expect(failed.code, failed.err || failed.out).toBe(1);
          const blocking = receipt(f);
          expect(blocking.seq).toBeGreaterThan(original.seq);
          expect(blocking).toMatchObject({
            sha: head,
            payload: {
              status: "fail",
              meta: startup
                ? { startup_failure: true }
                : {
                    stages: [
                      { stage: "check", exit_code: 0 },
                      { stage: "alternate", exit_code: 19 },
                    ],
                  },
            },
          });
        } finally {
          if (startup) renameSync(path + ".saved", path);
          else rmSync(flag);
        }
        success(runVerify(f, app, "child", "--replace"));
        const recovery = receipt(f);
        f.closeChild();
        // Preserve a valid close event while removing its later success from the historical fixture.
        history(f, child, recovery.seq, (payload) => {
          payload.status = "info";
        });
        app.merge("--no-ff");
        expect(f.absorb().results[0].verification).toMatchObject({
          inherited: false,
          reason: expect.stringMatching(/failed/i),
        });
        expect(f.readiness(app.name).ready).toBe(false);
        success(runVerify(f, app, "parent"));
        expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
      });
    },
    timeout,
  );
}

test(
  "A03 legacy isolated absorb proof supports the original verification and replays without new receipts",
  async () => {
    await withAbsorbFixture((f) => {
      verificationConfig(f, "isolated");
      const app = f.repo("app");
      f.task(parentSession, parent);
      const childBase = app.startParent();
      f.attach("parent", app, app.base, childBase);
      f.freeze(parentSession, parent);
      f.review("parent", app, app.base, childBase);
      f.task(childSession, child, "--parent", parent);
      app.startChild(childBase);
      const head = app.childCommit("child.txt", "Reviewed addition");
      f.attach("child", app, childBase, head);
      f.freeze(childSession, child);
      f.review("child", app, childBase, head);
      success(runVerify(f, app, "child"));
      useHistoricalReceipt(f, receipt(f));
      f.closeChild();
      app.merge();
      f.absorb();
      const absorbed = f.event("CHILD_ABSORBED");
      history(f, parent, absorbed.seq, (payload) => {
        const result = payload.results[0];
        delete result.required_evidence;
        delete result.verification.environment;
        delete result.verification.waivers;
      });
      expect(f.status().task.children).toMatchObject([{ task_id: child, absorbed: [app.name] }]);
      expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
      const replay = f.absorb();
      expect(replay).toMatchObject({ reused: true, results: [{ verification: { inherited: true } }] });
      expect(replay.results[0]).not.toHaveProperty("required_evidence");
      expect(replay.results[0].verification).not.toHaveProperty("waivers");
      expect(f.status().events.filter(({ event_type }) => event_type === "CHILD_ABSORBED")).toHaveLength(1);
    });
  },
  timeout,
);

for (const defect of [
  null,
  "original-fail",
  "missing-approval",
  "approval-seq",
  "targeted-seq",
  "targeted-fail",
  "approval-repo",
  "approval-stage",
  "approval-head",
  "approval-round",
] as const) {
  test(
    `V03/V04 ${defect ?? "valid waiver"} is checked against the original child verification binding`,
    async () => {
      await withAbsorbFixture((f) => {
        const argv = f.config.extensions.actions.alternate.argv;
        argv.splice(
          0,
          argv.length,
          "bun",
          "-e",
          `console.log(${JSON.stringify(protocol(["fixture check regression"]))}); process.exit(19)`,
        );
        f.config.extensions.actions.alternate.inputs = [];
        verificationConfig(f, "isolated");
        const { app, head } = prepare(f, true, false);
        const failed = runVerify(f, app, "child");
        expect(failed.code, failed.err || failed.out).toBe(1);
        const original = receipt(f);
        expect(original.payload).toMatchObject({
          status: "fail",
          meta: {
            stages: [
              { stage: "check", exit_code: 0 },
              {
                stage: "alternate",
                exit_code: 19,
                failure_fingerprint: { version: 1, features: [expect.any(String)] },
              },
            ],
          },
        });
        const { waiver_id: id } = f.ledger(
          childSession,
          "waiver",
          "create",
          "--task",
          child,
          "--repo",
          app.name,
          "--sha",
          head,
          "--stage",
          "alternate",
          "--reason",
          "Fixture baseline waiver",
        );
        expect(id).toMatch(/^bw-/);
        approveAbsorbWaiver(f, id);
        const approval = f.event("BASELINE_WAIVER_APPROVED", child);
        success(runVerify(f, app, "child", "--kind", "test", "--", "bun", "test", "./targeted.test.ts"));
        const targeted = receipt(f, child, "test");
        success(runVerify(f, app, "child"));
        const passed = receipt(f);
        const reference = {
          stage_id: "alternate",
          waiver_id: id,
          waiver_approval_seq: approval.seq,
          targeted_seq: targeted.seq,
        };
        expect(passed.payload).toMatchObject({
          status: "pass",
          meta: {
            stages: [
              { stage: "check" },
              {
                stage: "alternate",
                exit_code: 19,
                waiver_id: id,
                waiver_approval_seq: approval.seq,
                targeted_seq: targeted.seq,
              },
            ],
          },
        });
        f.closeChild();
        if (defect) {
          let edit = approval;
          if (defect === "approval-stage" || defect === "approval-round")
            edit = f.event("BASELINE_WAIVER_CREATED", child);
          if (defect === "targeted-fail") edit = targeted;
          if (["original-fail", "approval-seq", "targeted-seq"].includes(defect)) edit = passed;
          history(f, child, edit.seq, (payload, event) => {
            switch (defect) {
              case "original-fail":
                payload.status = "info";
                break;
              case "missing-approval":
                payload.waiver_id = "bw-9999-abcd";
                break;
              case "approval-seq":
                payload.meta.stages[1].waiver_approval_seq = original.seq;
                break;
              case "targeted-seq":
                delete payload.meta.stages[1].targeted_seq;
                break;
              case "targeted-fail":
                payload.status = "fail";
                break;
              case "approval-repo":
                payload.repo = "stable";
                event.repo = "stable";
                break;
              case "approval-stage":
                payload.stage_id = "check";
                break;
              case "approval-head":
                payload.head = app.git("rev-parse", `${head}^`);
                event.sha = payload.head;
                break;
              case "approval-round":
                payload.freeze_seq = 0;
                break;
            }
          });
        }
        app.merge("--no-ff");
        const result = f.absorb().results[0];
        if (defect) {
          expect(result.verification.inherited).toBe(false);
          expect(result.next_steps).toContain(`forge verify --task ${parent} --repo ${app.name} --isolated`);
          expect(f.readiness(app.name).ready).toBe(false);
        } else {
          expect(result.verification).toMatchObject({
            inherited: true,
            source: { seq: passed.seq, entry_hash: passed.entry_hash },
            waivers: [reference],
          });
          const disclosed = expect.objectContaining({
            repo: app.name,
            child_id: child,
            kind: "verify",
            receipt_seq: passed.seq,
            waived_stages: [reference],
          });
          expect(f.readiness(app.name)).toMatchObject({
            ready: true,
            evidence_sources: expect.arrayContaining([disclosed]),
          });
          const text = f.call(parentSession, "ledger", "readiness", parent, "--repo", app.name);
          expect(text.code, text.err + text.out).toBe(0);
          expect(text.out).toContain(id);
          f.ledger(parentSession, "close", parent);
          const gate = JSON.parse(f.event("TASK_CLOSED").payload_json).gate_snapshot;
          expect(gate.attachments[0].evidence_sources).toContainEqual(disclosed);
          const audit = JSON.parse(
            readFileSync(join(f.s.work, ".workbench/audit", parent, "summary.json"), "utf8"),
          );
          expect(audit.evidence_sources).toContainEqual(disclosed);
        }
        expect(
          JSON.parse(f.status(child).events.find(({ seq }) => seq === original.seq)!.payload_json).status,
        ).toBe("fail");
        expect(f.ledger(parentSession, "waiver", "list", "--task", parent)).toEqual([]);
      });
    },
    timeout,
  );
}
