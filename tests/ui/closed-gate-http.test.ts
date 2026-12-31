import { expect, test } from "bun:test";
import { renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import { bindingRoles } from "../../src/ledger/spec/review-floors";
import { historicalReviewBindings } from "../../src/ledger/spec/spec-state";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { isolateHome } from "../helpers/hermetic";
import {
  type ClosedDetail,
  closedFields,
  closedReadProbe,
  emptyDoctorReads,
  historicClose,
} from "./closed-gate-fixture";
import { fixtureTime, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

isolateHome();

const route = instancePath("gates") + "/overview";
const detailPath = (task: string) => taskPath("gates", task);
const timeout = 45_000;
type Fixture = ReturnType<typeof projectionFixture>;
type ArchivedOverview = Omit<Overview, "archived_tasks"> & {
  archived_tasks: Array<
    Overview["archived_tasks"][number] & ReturnType<typeof closedFields> & { gap_count?: number }
  >;
};
const ids = ["closed-push", "closed-local", "closed-force"] as const;
const forcedFailure = "Lock fixture verification failed";
const forcedReason = "Stopped after fixture verification failure";

function failVerification(w: Fixture, id: string, round: number, mount: Fixture["app"] = w.app) {
  w.ledger.recordEvidence({
    task_id: id,
    repo: mount.repo,
    branch: mount.branch,
    sha: mount.head,
    kind: "verify",
    source: "tool",
    actor: "tool",
    status: "fail",
    summary: forcedFailure,
    meta: {
      mode: "all",
      review_task_id: id,
      environment: "isolated",
      policy_sha256: verificationPolicy(
        w.workspace.path,
        mount.repo,
        mount.head,
        resolveInstance(w.workspace.path),
        "isolated",
        mount.dir,
      ),
      freeze_seq: round,
      stages: [{ stage: "check", exit_code: 7 }],
    },
  });
}

function openLocal(w: Fixture, task: string, mount = w.app) {
  openTask(w.ledger, task);
  w.attach(task, mount);
}

test.each([false, true])(
  "legacy attachment aliases support repository amendments and checkout-free archive reads (recorded worktree: %s)",
  async (recordedWorktree) => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const api = w.clone();
      const task = "legacy-attachment";
      const { ledger, app } = w;
      const root = w.workspace.path;
      const alias = "app-link";
      symlinkSync(app.dir, join(root, alias));
      openTask(ledger, task);
      // The old writer persisted the input alias, with a checkout only when supplied or registered.
      const worktree = recordedWorktree ? app.dir : null;
      const attachedAt = new Date().toISOString();
      const attachment = withImmediateTx(ledger.db, () => {
        ledger.db
          .query(
            "INSERT INTO task_repos(repo,branch,worktree,task_id,base_sha,head_sha,attached_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(alias, app.branch, worktree, task, app.base, app.head, attachedAt);
        return appendEventInTx(ledger.db, {
          task_id: task,
          event_type: "REPO_ATTACHED",
          actor: "agent",
          repo: alias,
          branch: app.branch,
          sha: app.head,
          ts: attachedAt,
          payload: { worktree, base_sha: app.base, head_sha: app.head },
        });
      });
      w.attach(task, api);
      const first = w.freeze(task);
      expect(
        ledger
          .getTaskRepos(task)
          .map(({ repo }) => repo)
          .sort(),
      ).toEqual(["api", "app"]);
      w.cli("amend", task, "--scope", "tech_spec", "--repo", alias, "--reason", "Fixture design revision");
      const amendment = ledger.getTaskEvents(task).at(-1)!;
      expect(JSON.parse(amendment.payload_json)).toMatchObject({
        repos: ["app"],
        review_repo_aliases: [{ attach_seq: attachment.seq, repo: "app" }],
      });
      w.cli("amend", task, "--scope", "tech_spec", "--repo", "app", "--reason", "Additional design revision");
      const repeated = JSON.parse(ledger.getTaskEvents(task).at(-1)!.payload_json);
      expect(repeated.repos).toEqual(["app"]);
      expect(repeated).not.toHaveProperty("review_repo_aliases");
      const revised = w.freeze(task);
      expect(revised).toBeGreaterThan(first);
      const appFloors = { business: first, quality: revised, comments: first, simplify: revised };
      const apiFloors = { business: first, quality: first, comments: first, simplify: first };
      expect(ledger.getSpecState(task).review_floor_seq).toEqual(appFloors);
      const binding = historicalReviewBindings(ledger, task).get(revised)!;
      expect(bindingRoles(binding, "app")).toEqual(appFloors);
      expect(bindingRoles(binding, "api")).toEqual(apiFloors);
      w.evidence(task, revised, app);
      w.evidence(task, revised, api);
      w.cli("close", task, "--no-archive");
      expect(ledger.getTask(task)?.status).toBe("CLOSED");
      f.registry();
      const firstServer = f.start();
      const originalProbe = closedReadProbe(root, ["app", alias, "api"]);
      let before: ClosedDetail;
      try {
        before = await f.json<ClosedDetail>(firstServer, detailPath(task));
        originalProbe.assertClosed("cold archive detail with original alias");
      } finally {
        originalProbe.restore();
      }
      expect(before.closure.status).toBe("available");
      expect(before.attachment_evidence.map(({ repo }) => repo).sort()).toEqual(["api", "app"]);
      for (const { repo, evidence_summary } of before.attachment_evidence) {
        expect(evidence_summary.review).toMatchObject({
          state: "passed",
          pass_count: 1,
          latest_pass: { repo, freeze_seq: revised, role: "quality" },
        });
        expect(evidence_summary.verify).toMatchObject({
          state: "passed",
          pass_count: 1,
          latest_pass: { repo, freeze_seq: revised },
        });
      }
      await firstServer.stop(true);
      unlinkSync(join(root, alias));
      renameSync(app.dir, join(root, "retired-app"));
      const server = f.start();
      const probe = closedReadProbe(root, ["app", alias, "api", "retired-app"]);
      try {
        for (const temperature of ["cold", "cached"]) {
          expect(await f.json<ClosedDetail>(server, detailPath(task))).toEqual(before);
          probe.assertClosed(temperature + " legacy archive detail");
          probe.reset();
        }
      } finally {
        probe.restore();
        await server.stop(true);
      }
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "T05 cold and cached HTTP archive projections need no current checkout, lock, or policy",
  async () => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const api = w.clone();
      writeFixtureFile(join(api.dir, "product.txt"), "Independent API revision\n");
      w.git(api.dir, "commit", "-am", "API candidate");
      api.head = w.git(api.dir, "rev-parse", "HEAD");
      expect(api.head).not.toBe(w.app.head);

      const doctorReads = await emptyDoctorReads(f, "gates", w.workspace.path, ["app", "api"]);
      const [push, , forced] = ids;
      const rounds = new Map<string, number>();
      for (const task of ids) {
        if (task === push) w.open(task);
        else openLocal(w, task);
        if (task === forced) w.attach(task, api);
        const round = w.freeze(task);
        rounds.set(task, round);
        w.evidence(task, round);
        if (task === forced) failVerification(w, task, round);
        if (task === push) w.sync(task);
        w.cli(
          "close",
          task,
          "--no-archive",
          ...(task === forced ? ["--force-incomplete", "--reason", forcedReason] : []),
        );
      }
      const expectedTimes = ids.map((task) => w.ledger.getTask(task)!.closed_at);
      f.registry();

      async function read(label: string) {
        const probe = closedReadProbe(w.workspace.path, ["app", "api"]);
        try {
          const server = f.start();
          async function cycle(temperature: string) {
            const result = await f.json<ArchivedOverview>(server, route);
            probe.assertClosed(label + " " + temperature + " overview", doctorReads);
            probe.reset();
            expect(result.active_tasks).toEqual([]);
            expect(result.attention.filter(({ kind }) => kind === "spec_drift")).toEqual([]);
            const views = [];
            for (const [index, task] of ids.entries()) {
              const detail = await f.json<ClosedDetail>(server, detailPath(task));
              probe.assertClosed(label + " " + temperature + " detail " + task);
              const card = result.archived_tasks.find(({ task_id }) => task_id === task)!;
              expect(card.status).toBe("CLOSED");
              expect(closedFields(card)).toEqual(closedFields(detail));
              expect(card.closure.captured_at).toBe(expectedTimes[index]);
              expect(card.closure.status).toBe("available");
              expect(detail.spec?.drift_detected).toBe(false);
              views.push({
                ...closedFields(detail),
                attachments: detail.attachment_evidence,
                gaps: card.gap_count,
              });
            }
            return views;
          }
          const cold = await cycle("cold");
          probe.reset();
          expect(await cycle("hot")).toEqual(cold);
          return cold;
        } finally {
          probe.restore();
        }
      }

      const baseline = await read("unchanged");
      for (const [i, endpoint] of ["push", "local"].entries()) {
        const result = baseline[i];
        expect(result.closure).toMatchObject({ endpoint, force_incomplete: false, force_reason: null });
        expect(result.stages.map(({ state }) => state)).toEqual([
          "pass",
          "pass",
          "pass",
          endpoint === "local" ? "not_applicable" : "pass",
        ]);
        for (const stage of result.stages)
          expect(stage.attachments).toEqual([
            { ...w.bind(rounds.get(ids[i])!), state: stage.state, missing: [] },
          ]);
        expect(result.gaps).toBe(0);
        expect(result.readiness).toMatchObject({ state: "pass", missing: [] });
        expect(result.evidence_summary.overall.state).toBe("passed");
        expect(result.attachments[0].evidence_summary.overall.state).toBe("passed");
        expect(JSON.stringify(result)).not.toMatch(/current_unverified|stale|insufficient/);
      }
      const partial = baseline[2];
      expect(partial.closure).toMatchObject({ force_incomplete: true, force_reason: forcedReason });
      expect(partial.stages[2].attachments).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            repo: w.app.repo,
            head_sha: w.app.head,
            state: "fail",
            missing: expect.arrayContaining([expect.stringMatching(/latest verify failed for app/)]),
          }),
          expect.objectContaining({
            repo: api.repo,
            head_sha: api.head,
            state: "insufficient",
            missing: [expect.any(String)],
          }),
        ]),
      );
      expect(partial.readiness?.missing).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/latest verify failed for app/),
          expect.stringMatching(/--repo api/),
        ]),
      );
      expect(partial.gaps).toBeGreaterThan(0);

      const configPath = join(w.workspace.path, ".workbench/workbench.yaml");
      const config = f.read(configPath);
      const scenarios = [
        { name: "branch deletion", branch: true },
        { name: "verification policy change", policy: true },
        { name: "new prepare action", prepare: true },
        { name: "deletion, policy, and prepare", branch: true, policy: true, prepare: true },
      ];
      for (const scenario of scenarios) {
        const doc = parseDocument(config);
        if (scenario.policy)
          doc.setIn(["extensions", "actions", "check", "argv"], ["true", "changed-policy"]);
        if (scenario.prepare) {
          doc.setIn(["extensions", "actions", "setup"], {
            purpose: "prepare",
            cwd: ".",
            argv: ["true"],
            inputs: [],
          });
          doc.setIn(["extensions", "verification", "prepare"], ["setup"]);
        }
        if (scenario.policy || scenario.prepare) writeFixtureFile(configPath, doc.toString());
        if (scenario.branch) {
          w.git(w.app.dir, "switch", "main");
          w.git(w.app.dir, "branch", "-D", w.app.branch);
        }
        try {
          expect(await read(scenario.name)).toEqual(baseline);
        } finally {
          if (scenario.branch) w.git(w.app.dir, "switch", "-c", w.app.branch, w.app.head);
          writeFixtureFile(configPath, config);
        }
      }
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "T06 neutral archived details preserve history and revalidate cached instance identity",
  async () => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const doctorReads = await emptyDoctorReads(f, "gates", w.workspace.path, ["app", "api"]);
      const legacy = "legacy-with-history";
      const oldForced = "legacy-forced";
      const malformed = ["missing-fields", "broken-shape", "unknown-state"];
      w.open(legacy);
      const round = w.freeze(legacy);
      w.evidence(legacy, round);
      w.sync(legacy);
      const event = historicClose(w.ledger, legacy, { summary: "Original closure fixture" });
      const secret = "fixture-private-closure-token";
      const reason = `Readable closure <span id="fixture-reason-html">synthetic</span> API_TOKEN=${secret} ${w.workspace.path}`;
      const valid = "valid-snapshot-control";
      w.open(valid);
      w.cli("close", valid, "--force-incomplete", "--reason", reason, "--no-archive");
      const captured = w.ledger.db
        .query<{ ts: string; payload_json: string }, [string]>(
          "SELECT ts, payload_json FROM events WHERE task_id=? AND event_type='TASK_CLOSED'",
        )
        .get(valid)!;
      const snapshot = JSON.parse(captured.payload_json).gate_snapshot;
      const { readiness, ...missingField } = snapshot;
      const badState = { ...snapshot, readiness: { ...readiness, state: "unrecognized" } };
      const variants = new Map<string, unknown>([
        [malformed[0], missingField],
        [malformed[1], ["broken"]],
        [malformed[2], badState],
      ]);
      for (const task of [oldForced, ...malformed]) {
        w.open(task);
        historicClose(
          w.ledger,
          task,
          {
            force_incomplete: true,
            force_reason: reason,
            ...(variants.has(task) && { gate_snapshot: variants.get(task) }),
          },
          captured.ts,
        );
      }

      const [entry] = f.entries;
      const other = f.workspace("replacement");
      openTask(other.ledger!, legacy, "Replacement fixture title");
      f.registry([entry]);
      const server = f.start();
      const persisted = () => ({
        schema: w.ledger.db.query("SELECT * FROM sqlite_schema ORDER BY name").all(),
        events: w.ledger.db.query("SELECT * FROM events ORDER BY task_id, seq").all(),
        tasks: w.ledger.db.query("SELECT * FROM tasks ORDER BY task_id").all(),
      });
      const before = persisted();
      const probe = closedReadProbe(w.workspace.path, ["app", "api"]);
      try {
        for (const cycle of ["cold", "hot"]) {
          const list = await f.json<ArchivedOverview>(server, route);
          expect(list.attention.filter(({ kind }) => kind === "spec_drift")).toEqual([]);
          expect(list.archived_tasks.find(({ task_id }) => task_id === valid)?.closure?.status).toBe(
            "available",
          );
          probe.assertClosed(cycle + " legacy overview", doctorReads);
          probe.reset();
          for (const task of [legacy, oldForced, ...malformed]) {
            const detail = await f.json<ClosedDetail>(server, detailPath(task));
            const card = list.archived_tasks.find(({ task_id }) => task_id === task)!;
            expect(closedFields(card)).toEqual(closedFields(detail));
            expect(card).not.toHaveProperty("gap_count");
            expect(detail).toMatchObject({
              stages: [],
              readiness: null,
              closure: {
                status: malformed.includes(task) ? "unavailable" : "missing",
                captured_at: null,
                force_incomplete: task !== legacy,
              },
            });
            for (const summary of [
              detail.evidence_summary,
              ...detail.attachment_evidence.map((x) => x.evidence_summary),
            ]) {
              expect(summary.overall).toMatchObject({ state: "archived", reason: null });
              expect(JSON.stringify(summary)).not.toMatch(/current_unverified|stale|insufficient/);
            }
            if (task === legacy) {
              expect(detail.reviews).toContainEqual(
                expect.objectContaining({ head_sha: w.app.head, freeze_seq: round }),
              );
              expect(detail.verification).toContainEqual(
                expect.objectContaining({ summary: "Fixture verification", status: "pass" }),
              );
              expect(detail.delivery).toContainEqual(
                expect.objectContaining({ stage: "push", status: "pass" }),
              );
              expect(detail.milestones).toContainEqual(
                expect.objectContaining({ event_type: "TASK_CLOSED", seq: event.seq }),
              );
            } else {
              expect(detail.closure.force_reason).toContain(
                'Readable closure <span id="fixture-reason-html">synthetic</span>',
              );
              expect(detail.closure.force_reason).not.toContain(secret);
              expect(detail.closure.force_reason).not.toContain(w.workspace.path);
            }
          }
          probe.assertClosed(cycle + " legacy and malformed requests");
          probe.reset();
        }

        const previous = await f.exchange(server, detailPath(legacy));
        f.registry([]);
        for (const path of [route, detailPath(legacy)]) {
          expect(await f.json(server, path, 404)).toMatchObject({ error: { code: "not_found" } });
        }
        f.registry([{ ...entry, root: other.path, registered_at: fixtureTime.replace("01T", "02T") }]);
        const replacement = await f.exchange(server, detailPath(legacy));
        expect(replacement.headers["x-forge-binding"]).not.toBe(previous.headers["x-forge-binding"]);
        expect(JSON.parse(replacement.body)).toMatchObject({
          task: { title: "Replacement fixture title", status: "OPEN" },
        });
        expect((await f.json<Overview>(server, route)).archived_tasks).toEqual([]);
        f.registry([entry]);
        expect(await f.json<ClosedDetail>(server, detailPath(legacy))).toMatchObject({
          closure: { status: "missing" },
        });
        expect((await f.json<ArchivedOverview>(server, route)).archived_tasks).toHaveLength(6);
        probe.assertClosed("restored registration", doctorReads);
        expect(persisted()).toEqual(before);
      } finally {
        probe.restore();
      }
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "T07 mixed lists keep live verification for OPEN and HANDED_OFF and preserve CANCELLED",
  async () => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const api = w.clone();
      const live = ["task-open", "task-handed"] as const;
      const closed = "task-closed";
      const cancelled = "task-cancelled";
      openLocal(w, closed);
      w.evidence(closed, w.freeze(closed));
      w.cli("close", closed, "--no-archive");
      openLocal(w, cancelled, api);
      w.evidence(cancelled, w.freeze(cancelled), api);
      const cancelledEvent = w.ledger.cancelTask({
        task_id: cancelled,
        reason: "Fixture cancelled unchanged",
      });
      const handoff = { ...api, dir: join(w.workspace.path, "handed-worktree"), branch: "handed" };
      w.git(api.dir, "worktree", "add", "-b", handoff.branch, handoff.dir, handoff.head);
      for (const [task, mount] of [
        [live[0], api],
        [live[1], handoff],
      ] as const) {
        openLocal(w, task, mount);
        w.evidence(task, w.freeze(task), mount);
      }
      w.ledger.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(live[1]);
      const cancelledBefore = w.ledger.getTask(cancelled);
      const verification = (id: string) => {
        const result = w.call("ledger", "readiness", id, "--json");
        return { exit: result.exitCode, body: JSON.parse(result.stdout.toString()) };
      };
      expect(verification(live[0])).toMatchObject({ exit: 0, body: { ready: true, missing: [] } });
      f.registry();
      const server = f.start();
      const probe = closedReadProbe(w.workspace.path, ["app", "api"]);
      try {
        const before = await f.json<ArchivedOverview>(server, route);
        for (const task of before.active_tasks) expect(task.evidence_summary.overall.state).toBe("fresh");
        expect(before.active_tasks.map(({ status }) => status).sort()).toEqual(["HANDED_OFF", "OPEN"]);
        expect(probe.inspect.mock.calls.length).toBeGreaterThan(0);
        expect(probe.mount.mock.calls.length).toBeGreaterThan(0);
        expect(probe.git.commands.some((argv) => argv.includes(api.dir))).toBe(true);
        expect(probe.git.commands.some((argv) => argv.includes(w.app.dir))).toBe(false);
        expect(probe.files).toContain(join(w.workspace.path, ".workbench/workbench.yaml"));
        expect(probe.files).toContain(join(api.dir, "contract.test"));
        expect(probe.files.some((path) => path.startsWith(w.app.dir + "/"))).toBe(false);
        const archivedBefore = before.archived_tasks.find(({ task_id }) => task_id === closed)!;
        const cancelledPath = detailPath(cancelled);
        const cancelledDetail = await f.json<TaskDetail>(server, cancelledPath);
        expect(cancelledDetail.task.status).toBe("CANCELLED");
        expect(cancelledDetail).not.toHaveProperty("closure");
        expect(cancelledDetail.milestones).toContainEqual(
          expect.objectContaining({ event_type: "TASK_CANCELLED" }),
        );

        const configPath = join(w.workspace.path, ".workbench/workbench.yaml");
        const config = parseDocument(f.read(configPath));
        config.setIn(["extensions", "actions", "check", "argv"], ["true", "drift"]);
        config.setIn(["extensions", "review", "required_roles", "targeted"], ["business"]);
        writeFixtureFile(configPath, config.toString());
        failVerification(w, live[0], w.ledger.getSpecState(live[0]).freeze_seq!, api);
        writeFixtureFile(
          join(w.workspace.path, ".workbench/specs", live[1], "scope.md"),
          "Real frozen document drift\n",
        );
        expect(verification(live[0])).toMatchObject({
          exit: 1,
          body: {
            ready: false,
            missing: expect.arrayContaining([
              expect.stringMatching(/verify|verification/i),
              expect.stringMatching(/business|review/i),
            ]),
          },
        });

        for (const [i, service] of [server, f.start()].entries()) {
          probe.reset();
          const after = await f.json<ArchivedOverview>(service, route);
          expect(after.attention).toContainEqual(
            expect.objectContaining({ kind: "spec_drift", task_id: live[1] }),
          );
          expect(closedFields(after.archived_tasks.find(({ task_id }) => task_id === closed)!)).toEqual(
            closedFields(archivedBefore),
          );
          expect(after.archived_tasks.find(({ task_id }) => task_id === cancelled)?.status).toBe("CANCELLED");
          expect(probe.mount.mock.calls.length).toBeGreaterThan(0);
          expect(probe.git.commands.some((argv) => argv.includes(w.app.dir))).toBe(false);
          expect(probe.files.some((path) => path.startsWith(w.app.dir + "/"))).toBe(false);
          for (const task of live) {
            const detail = await f.json<TaskDetail>(service, detailPath(task));
            const card = after.active_tasks.find(({ task_id }) => task_id === task)!;
            expect(detail.stages).toEqual(card.stages);
            expect(detail.evidence_summary).toEqual(card.evidence_summary);
            expect(detail.evidence_summary.overall.state).toBe("stale");
            expect(detail.stages[1].state).toBe("insufficient");
            if (task === live[0]) {
              expect(detail.verification).toContainEqual(
                expect.objectContaining({ summary: forcedFailure, status: "fail" }),
              );
              expect(detail.stages[2].state).toBe("fail");
            } else {
              expect(detail.spec?.drift_detected).toBe(true);
              expect(detail.stages[0].state).toBe("fail");
            }
          }
          probe.reset();
          expect((await f.json<ClosedDetail>(service, detailPath(closed))).closure.status).toBe("available");
          probe.assertClosed("mixed instance CLOSED detail " + i);
          expect((await f.json<ArchivedOverview>(service, route)).active_tasks).toEqual(after.active_tasks);
        }
        expect(w.ledger.getTask(cancelled)).toEqual(cancelledBefore);
        expect(w.ledger.getTask(cancelled)?.closed_at).toBe(cancelledEvent.closed_at);
      } finally {
        probe.restore();
      }
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "CLOSED verification diagnostic history preserves safe reasons without current checkout inputs",
  async () => {
    const f = httpFixture();
    try {
      const w = projectionFixture(f);
      const doctorReads = await emptyDoctorReads(f, "gates", w.workspace.path, ["app", "api"]);
      const task = "closed-diagnostics";
      openLocal(w, task);
      const round = w.freeze(task);
      const safe = "src/changed.ts";
      const canary = "fixture-diagnostic-secret";
      const contaminated = `${w.workspace.path}/app, API_TOKEN=${canary}, <script>alert(1)</script>`;
      for (const [status, content] of [
        ["pass", safe],
        ["fail", contaminated],
      ] as const) {
        w.ledger.recordEvidence({
          task_id: task,
          repo: w.app.repo,
          branch: w.app.branch,
          sha: w.app.head,
          kind: "verify",
          source: "tool",
          actor: "tool",
          status,
          summary: "Fixture diagnostic verification",
          meta: {
            mode: "all",
            review_task_id: task,
            environment: "isolated",
            policy_sha256: verificationPolicy(
              w.workspace.path,
              w.app.repo,
              w.app.head,
              resolveInstance(w.workspace.path),
              "isolated",
              w.app.dir,
            ),
            freeze_seq: round,
            stages: [
              {
                stage: "check",
                exit_code: status === "pass" ? 0 : 7,
                non_inherited_reason: "affected_paths_changed",
                non_inherited_detail: content,
              },
            ],
          },
        });
      }
      w.cli("close", task, "--force-incomplete", "--reason", forcedReason, "--no-archive");
      const events = () => w.ledger.db.query("SELECT * FROM events WHERE task_id=? ORDER BY seq").all(task);
      const before = events();
      f.registry();
      const server = f.start();
      const probe = closedReadProbe(w.workspace.path, ["app", "api"]);
      const reason = { stage: "check", non_inherited_reason: "affected_paths_changed" };
      const safeDiagnostic = { ...reason, non_inherited_detail: safe };
      try {
        for (const cycle of ["cold", "hot"]) {
          const overview = await f.json<ArchivedOverview>(server, route);
          probe.assertClosed(cycle + " diagnostic overview", doctorReads);
          probe.reset();
          const detail = await f.json<ClosedDetail>(server, detailPath(task));
          probe.assertClosed(cycle + " diagnostic detail");
          probe.reset();
          const card = overview.archived_tasks.find(({ task_id }) => task_id === task)!;
          expect(card.status).toBe("CLOSED");
          expect(card.closure.status).toBe("available");
          expect(card.evidence_summary).toEqual(detail.evidence_summary);
          const summary = card.evidence_summary.verify;
          expect(summary.latest_pass?.stage_diagnostics).toEqual([safeDiagnostic]);
          expect(summary.latest_failure?.stage_diagnostics).toEqual([reason]);
          const rows = detail.verification.filter(
            ({ summary }) => summary === "Fixture diagnostic verification",
          );
          expect(rows).toHaveLength(2);
          expect(rows.find(({ status }) => status === "pass")).toMatchObject(safeDiagnostic);
          const failed = rows.find(({ status }) => status === "fail");
          expect(failed).toMatchObject(reason);
          expect(failed).not.toHaveProperty("non_inherited_detail");
          expect(JSON.stringify([card, rows])).not.toContain(canary);
          expect(JSON.stringify([card, rows])).not.toContain("<script>");
          expect(JSON.stringify([card, rows])).not.toContain(w.workspace.path);
        }
        expect(events()).toEqual(before);
      } finally {
        probe.restore();
      }
    } finally {
      await f.close();
    }
  },
  timeout,
);
