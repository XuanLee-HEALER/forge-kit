import { expect, test } from "bun:test";
import { renameSync } from "node:fs";
import { join } from "node:path";
import { taskGates } from "../../src/ui/projections/task-gates";
import type { StageAttachment, StageState, TaskDetail } from "../../ui/src/contracts";
import { isolateHome } from "../helpers/hermetic";
import { httpFixture, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { gitProbe } from "./projection-cache-fixture";
import { expectStageContract, projectionFixture } from "./projection-fixture";

isolateHome();

type Projection = Pick<TaskDetail, "stages"> & { readiness: unknown };
type Binding = Omit<StageAttachment, "state" | "missing">;
const timeout = 45_000;
const missingPush = /push.*(?:receipt|evidence)|(?:receipt|evidence).*push/i;
const noMounts = "Task has no attached repositories.";
const unsafeCheckout = "The attached checkout or its locked inputs could not be verified safely.";

async function waitForProjection<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  const deadline = performance.now() + 35_000;
  do {
    const value = await read();
    if (ready(value)) return value;
    await Bun.sleep(100);
  } while (performance.now() < deadline);
  throw new Error("Legacy projection did not converge after non-anchor change");
}

function expectBinding(
  projection: Projection,
  binding: Binding,
  states: [StageState, StageState, StageState, StageState],
) {
  expect(projection.stages.map(({ state }) => state)).toEqual(states);
  for (const [index, gate] of projection.stages.entries()) {
    expect(gate.attachments).toEqual([{ ...binding, state: states[index], missing: expect.any(Array) }]);
    if (states[index] === "pass") {
      expect(gate.missing).toEqual([]);
      expect(gate.attachments[0].missing).toEqual([]);
    } else {
      expect(gate.attachments[0].missing.length).toBeGreaterThan(0);
      expect(gate.missing).toEqual(expect.arrayContaining(gate.attachments[0].missing));
    }
  }
}

function expectPassed(projection: Projection, binding: Binding) {
  expectBinding(projection, binding, ["pass", "pass", "pass", "pass"]);
  expect(projection.readiness).toEqual({
    state: "pass",
    missing: [],
    attachments: [
      {
        ...binding,
        state: "pass",
        reason: null,
        result: expect.objectContaining({ ready: true, missing: [] }),
      },
    ],
  });
}

test(
  "T01 requires an exact push receipt before Ship passes and preserves closed history",
  async () => {
    const f = httpFixture();
    try {
      const fixture = projectionFixture(f);
      const id = "exact-push";
      fixture.open(id);
      const binding = fixture.bind(fixture.freeze(id));
      fixture.evidence(id, binding.freeze_seq!);
      const http = fixture.start();

      expect(JSON.parse(fixture.cli("readiness", id, "--json"))).toMatchObject({
        ready: true,
        missing: [],
        freeze_seq: binding.freeze_seq,
        bindings: [{ repo: binding.repo, branch: binding.branch, head: binding.head_sha }],
      });
      const before = await http.active(id);
      expect(before.task.status).toBe("OPEN");
      expectBinding(before, binding, ["pass", "pass", "pass", "insufficient"]);
      expect(before.stages[3].missing).toEqual([expect.stringMatching(missingPush)]);
      expect(before.delivery).toEqual([]);

      fixture.sync(id);
      const shipped = await http.active(id);
      expectPassed(shipped, binding);
      expect(shipped.delivery).toEqual([
        expect.objectContaining({ ...binding, stage: "push", status: "pass" }),
      ]);

      fixture.cli("close", id, "--no-archive");
      const closed = await http.detail(id);
      expect(closed.task.status).toBe("CLOSED");
      expectPassed(closed, binding);
      const archive = await http.overview();
      expect(archive.active_tasks).toEqual([]);
      expect(archive.archived_tasks).toEqual([
        {
          ...closed.task,
          child_count: 0,
          open_child_count: 0,
          pending_absorb_count: 0,
          evidence_summary: closed.evidence_summary,
          closure: closed.closure,
          gap_count: 0,
          readiness: closed.readiness,
          stages: closed.stages,
        },
      ]);
      expect(Object.keys(archive.archived_tasks[0]).sort()).toEqual([
        "child_count",
        "closed_at",
        "closure",
        "created_at",
        "endpoint",
        "evidence_summary",
        "gap_count",
        "open_blockers",
        "open_child_count",
        "parent_task_id",
        "pending_absorb_count",
        "readiness",
        "stages",
        "status",
        "task_id",
        "title",
        "updated_at",
        "verification_depth",
      ]);
      expect(archive.archived_tasks[0].parent_task_id).toBeNull();

      const legacy = "closed-without-receipt";
      fixture.open(legacy);
      const legacyBinding = fixture.bind(fixture.freeze(legacy));
      fixture.evidence(legacy, legacyBinding.freeze_seq!);
      fixture.ledger.closeTask({
        task_id: legacy,
        archive: false,
        forceIncomplete: true,
        forceReason: "Historical fixture without a push receipt",
      });
      const historical = await http.detail(legacy);
      expect(historical.task.status).toBe("CLOSED");
      expectBinding(historical, legacyBinding, ["pass", "pass", "pass", "insufficient"]);
      expect(historical.stages[3].missing).toEqual([expect.stringMatching(missingPush)]);
      expect(historical.delivery).toEqual([]);
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "T02 evidence stays with its repository when branch, SHA and freeze match",
  async () => {
    const f = httpFixture();
    try {
      const fixture = projectionFixture(f);
      const id = "equal-revision";
      fixture.open(id);
      fixture.attach(id, fixture.clone());
      const app = fixture.bind(fixture.freeze(id));
      const api = { ...app, repo: "api" };
      fixture.evidence(id, app.freeze_seq!);
      fixture.sync(id);

      const detail = await fixture.start().active(id);
      expect(detail.stages.map(({ state }) => state)).toEqual([
        "pass",
        "insufficient",
        "insufficient",
        "insufficient",
      ]);
      for (const gate of detail.stages) {
        expect(gate.attachments).toHaveLength(2);
        expect(gate.attachments).toContainEqual({ ...app, state: "pass", missing: [] });
        expect(gate.attachments).toContainEqual({
          ...api,
          state: gate.state,
          missing: gate.missing,
        });
      }
      expect(detail.stages[1].missing).toEqual([expect.stringMatching(/review/i)]);
      expect(detail.stages[2].missing).toEqual([expect.stringMatching(/verif/i)]);
      expect(detail.stages[3].missing).toEqual([expect.stringMatching(missingPush)]);
      expect(detail.readiness!.attachments).toEqual(
        expect.arrayContaining([
          {
            ...app,
            state: "pass",
            reason: null,
            result: expect.objectContaining({ ready: true, missing: [] }),
          },
          {
            ...api,
            state: "insufficient",
            reason: null,
            result: expect.objectContaining({
              ready: false,
              missing: expect.arrayContaining(detail.stages[3].missing),
            }),
          },
        ]),
      );
      const expectedGaps = detail.stages
        .slice(1)
        .flatMap(({ missing }) => missing.map((gap) => `api:${api.branch} · ${gap}`));
      expect(detail.readiness!.missing.toSorted()).toEqual([...new Set(expectedGaps)].sort());
    } finally {
      await f.close();
    }
  },
  timeout,
);

test(
  "T03 reattaching the same binding requires a newer push receipt",
  async () => {
    const f = httpFixture();
    try {
      const fixture = projectionFixture(f);
      const id = "reattached-push";
      fixture.open(id);
      const binding = fixture.bind(fixture.freeze(id));
      fixture.evidence(id, binding.freeze_seq!);
      fixture.sync(id);
      const http = fixture.start();
      const before = await http.active(id);
      expectPassed(before, binding);
      const [old] = before.delivery;
      expect(old).toMatchObject({ ...binding, stage: "push", status: "pass" });

      const reattached = fixture.attach(id);
      const missing = await http.active(id);
      expect(missing.delivery).toEqual([old]);
      expect(old.seq).toBeLessThan(reattached.seq);
      expect(missing.stages[3]).toMatchObject({
        state: "insufficient",
        missing: [expect.stringMatching(missingPush)],
        attachments: [{ ...binding, state: "insufficient", missing: [expect.stringMatching(missingPush)] }],
      });

      fixture.sync(id);
      const after = await http.active(id);
      expect(after.stages[3]).toEqual(before.stages[3]);
      expect(after.delivery).toEqual([
        expect.objectContaining({ ...binding, stage: "push", status: "pass" }),
        old,
      ]);
      expect(after.delivery[0].seq).toBeGreaterThan(reattached.seq);
    } finally {
      await f.close();
    }
  },
  timeout,
);

test("T04 unfrozen, amendment and lock drift block later gates until the lock is restored", async () => {
  const f = httpFixture();
  try {
    const fixture = projectionFixture(f);
    const id = "lock-recovery";
    fixture.open(id);
    const http = fixture.start();
    const unfrozen = await http.active(id);
    expectBinding(unfrozen, fixture.bind(null), ["unfrozen", "insufficient", "insufficient", "unfrozen"]);
    expect(unfrozen.stages[0].missing).toEqual(["A confirmed frozen specification is required for delivery"]);

    const original = fixture.bind(fixture.freeze(id));
    fixture.evidence(id, original.freeze_seq!);
    fixture.sync(id);
    expectPassed(await http.active(id), original);

    fixture.ledger.amendSpec({ task_id: id, scope: "requirement", reason: "Revisit fixture requirement" });
    const amended = await http.active(id);
    expectBinding(amended, original, ["unfrozen", "insufficient", "insufficient", "unfrozen"]);
    expect(amended.spec).toMatchObject({ state: "AMENDED", freeze_seq: original.freeze_seq });
    expect(amended.stages[0].missing).toEqual([expect.stringMatching(/AMENDED.*freeze/i)]);

    const revised = fixture.bind(fixture.freeze(id));
    expect(revised.freeze_seq!).toBeGreaterThan(original.freeze_seq!);
    fixture.evidence(id, revised.freeze_seq!);
    fixture.sync(id);
    const baseline = await http.active(id);
    expectPassed(baseline, revised);

    writeFixtureFile(fixture.testFile, "Changed locked test\n");
    const drifted = await waitForProjection(
      () => http.active(id),
      (detail) => detail.spec?.drift_detected === true,
    );
    expectBinding(drifted, revised, ["fail", "insufficient", "insufficient", "fail"]);
    expect(drifted.spec).toMatchObject({
      drift_detected: true,
      drifted_locked_tests: ["app/contract.test"],
    });
    expect(drifted.stages[0].missing).toContain("Frozen lock drift: app/contract.test");
    expect(drifted.stages[0].attachments[0].missing).toEqual([expect.stringContaining("app/contract.test")]);
    writeFixtureFile(fixture.testFile, fixture.lockContents);
    const restored = await waitForProjection(
      () => http.active(id),
      (detail) => detail.spec?.drift_detected === false,
    );
    expect(restored.spec).toEqual(baseline.spec);
    expect(restored.stages).toEqual(baseline.stages);
    expect(restored.readiness).toEqual(baseline.readiness);
  } finally {
    await f.close();
  }
}, 90_000);

function expectUnknown(projection: Projection, binding: Binding) {
  expectBinding(projection, binding, ["insufficient", "insufficient", "insufficient", "insufficient"]);
  expect(projection.readiness).toEqual({
    state: "insufficient",
    missing: [`${binding.repo}:${binding.branch} · ${unsafeCheckout}`],
    attachments: [{ ...binding, state: "insufficient", result: null, reason: unsafeCheckout }],
  });
  for (const gate of projection.stages) expect(gate.missing).toEqual([unsafeCheckout]);
}

test(
  "T05 handles absent, unreadable and changing checkouts and recovers on refresh",
  async () => {
    const f = httpFixture();
    try {
      const fixture = projectionFixture(f);
      const id = "checkout-recovery";
      const empty = "no-mounts";
      openTask(fixture.ledger, empty);
      fixture.open(id);
      const binding = fixture.bind(fixture.freeze(id));
      fixture.evidence(id, binding.freeze_seq!);
      fixture.sync(id);
      const http = fixture.start();
      const project = (task: string) =>
        taskGates(fixture.ledger, fixture.ledger.getTask(task)!, fixture.ledger.getTaskRepos(task));
      const absent = project(empty);
      expectStageContract(absent.stages);
      expect(absent.stages.map(({ state, missing, attachments }) => [state, missing, attachments])).toEqual([
        ["unfrozen", ["Specification is not frozen."], []],
        ["insufficient", [noMounts], []],
        ["insufficient", [noMounts], []],
        ["insufficient", [noMounts], []],
      ]);
      expect(absent.readiness).toEqual({ state: "insufficient", missing: [noMounts], attachments: [] });
      const { evidenceChecks: _emptyEvidence, ...publicAbsent } = absent;
      expect(await http.active(empty)).toMatchObject(publicAbsent);

      const baseline = await http.active(id);
      expectPassed(baseline, binding);
      const { dir, head, base, branch } = fixture.app;
      const dotGit = join(dir, ".git");
      const hidden = join(dir, "fixture-git-hidden");
      renameSync(dotGit, hidden);
      try {
        const unknown = project(id);
        expectStageContract(unknown.stages);
        expectUnknown(unknown, { ...binding, head_sha: null });
        const { evidenceChecks: _unknownEvidence, ...publicUnknown } = unknown;
        expect(await http.active(id)).toMatchObject(publicUnknown);
      } finally {
        renameSync(hidden, dotGit);
      }

      const ref = `refs/heads/${branch}`;
      let reads = 0;
      const intercept = gitProbe((command) => {
        // Change the real ref at the second checkout-identity observation in the worker.
        if (command[2] === dir && command.slice(-3).join(" ") === `rev-parse HEAD ${ref}` && ++reads === 2)
          fixture.git(dir, "update-ref", ref, base, head);
      });
      try {
        const candidate = f.start();
        const response = await f.exchange(candidate, taskPath("gates", id));
        expect([200, 503]).toContain(response.status);
        if (response.status === 200) {
          const detail = JSON.parse(response.body) as TaskDetail & { freshness: { stale: boolean } };
          expect(detail.stages.every(({ state }) => state === "pass")).toBe(false);
        }
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(fixture.git(dir, "rev-parse", "HEAD")).toBe(base);
      } finally {
        intercept.restore();
        fixture.git(dir, "update-ref", ref, head);
      }

      const recovered = await http.active(id);
      expect(recovered.stages).toEqual(baseline.stages);
      expect(recovered.readiness).toEqual(baseline.readiness);
      expect(recovered.milestones).toEqual(baseline.milestones);
    } finally {
      await f.close();
    }
  },
  timeout,
);
