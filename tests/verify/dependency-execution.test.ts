import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import {
  fullVerificationStatus,
  type FullVerificationMeta,
  recordedVerificationSelection,
} from "../../src/verification-contracts/verification-receipt";
import { resolveInstance } from "../../src/workbench/instance";
import { changeSelectionFixture, selectionTask, skipped } from "./change-selection-fixture";

const dag = [
  { id: "build" },
  { id: "docs", dependsOn: [] },
  { id: "test", dependsOn: ["build", "docs"] },
  { id: "package", dependsOn: ["test"] },
  { id: "tail" },
];
const ids = dag.map(({ id }) => id);
const blocked = (id: string, ...blocked_by: string[]) => ({ id, reason: "dependency_failed", blocked_by });

test("V01 valid inherited and replacement stage lists execute in order", () => {
  const f = changeSelectionFixture(["app", "other"]);
  try {
    f.configure(
      [
        { id: "build" },
        { id: "docs", dependsOn: [] },
        { id: "test", dependsOn: ["build"] },
        { id: "package", dependsOn: ["test", "docs"] },
      ],
      { repos: { other: { stages: ["build", "test"] } } },
    );
    const app = f.changedRepo();
    const other = f.repo("other", undefined, (dir) => {
      f.write(dir, "change.txt", "candidate");
      return f.commit(dir, "candidate", ["change.txt"]);
    });
    f.open([app, other]);
    for (const [repo, expected] of [
      [app, ids.slice(0, 4)],
      [other, ["build", "test"]],
    ] as const) {
      f.review(repo);
      const offset = f.events().length;
      const result = f.checkPass(f.verify(repo));
      expect(result.results.map((row: { stage: string }) => row.stage)).toEqual([...expected]);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual([...expected]);
      expect(f.evidence().at(-1)?.meta).toMatchObject({
        selected_stages: expected,
        stages: expected.map((stage) => ({ stage, exit_code: 0 })),
      });
      expect(f.readiness(repo.name)).toMatchObject({ ready: true });
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V02 rejects invalid graphs and policies before starting a stage", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(dag);
    const r = f.changedRepo();
    f.open([r]);
    const invalid = [
      ...(
        [
          ["build", /array/i],
          [[7], /valid stage ID/i],
          [["bad/id"], /valid stage ID/i],
          [["build", "build"], /duplicate/i],
          [["missing"], /unknown stage/i],
          [["test"], /self/i],
        ] as const
      ).map(([dependsOn, cause]) => ({
        stages: [{ id: "build" }, { id: "test", dependsOn }],
        literal: /depends_on/i,
        cause,
      })),
      {
        stages: [
          { id: "build", dependsOn: ["test"] },
          { id: "test", dependsOn: ["build"] },
        ],
        literal: /depends_on/i,
        cause: /cycle/i,
      },
      {
        stages: [
          { id: "build", dependsOn: ["package"] },
          { id: "test", dependsOn: ["build"] },
          { id: "package", dependsOn: ["test"] },
        ],
        literal: /depends_on/i,
        cause: /cycle/i,
      },
      {
        stages: [
          { id: "ship", purpose: "delivery" as const },
          { id: "test", dependsOn: ["ship"] },
        ],
        literal: /depends_on/i,
        cause: /verif/i,
      },
      {
        stages: [{ id: "ship", purpose: "delivery" as const, dependsOn: [] }, { id: "test" }],
        literal: /depends_on/i,
        cause: /verif/i,
      },
      ...[
        { stages: ["test", "build", "docs"] },
        { stages: ["test"] },
        { repos: { app: { stages: ["test", "build", "docs"] } } },
        { repos: { app: { stages: ["test"] } } },
      ].map((policy, index) => ({
        stages: dag,
        policy,
        literal: /depends_on/i,
        cause: index % 2 === 0 ? /earlier|order/i : /missing/i,
      })),
      ...["true", 1, null].flatMap((value) => [
        { stages: dag, policy: { fail_fast: value }, literal: /fail_fast/i },
        { stages: dag, policy: { repos: { app: { fail_fast: value } } }, literal: /fail_fast/i },
      ]),
    ];
    for (const c of invalid) {
      f.configure(c.stages, "policy" in c ? (c.policy as Record<string, unknown>) : {});
      expect(() => resolveInstance(f.s.work)).toThrow(c.literal);
      for (const result of [f.call("doctor", f.s.work, "--json"), f.verify(r)]) {
        expect(result.code, result.err + result.out).not.toBe(0);
        expect(result.err + result.out).toMatch(c.literal);
        if ("cause" in c) expect(result.err + result.out).toMatch(c.cause as RegExp);
      }
      expect(f.events()).toEqual([]);
    }
    f.configure(dag);
    f.checkPass(f.verify(r));
    expect(f.events().map(({ id }) => id)).toEqual(ids);
  } finally {
    f.s.cleanup();
  }
}, 90_000);

test("V03/V07 independent failures continue in both environments and obey repo-specific fail_fast", () => {
  const f = changeSelectionFixture(["app", "other"]);
  try {
    const stages = ids.map((id) => ({ id }));
    f.configure(stages);
    const app = f.changedRepo(),
      other = f.repo("other", undefined, (dir) => {
        f.write(dir, "change.txt", "candidate");
        return f.commit(dir, "candidate", ["change.txt"]);
      });
    f.open([app, other]);
    f.review(app);
    f.review(other);
    writeFileSync(f.control, JSON.stringify({ docs: { exit: 17 }, test: { exit: 23 } }));
    const run = (repo: typeof app, early: boolean, ...args: string[]) => {
      const offset = f.events().length,
        count = f.evidence().length;
      const result = f.verify(repo, ...args);
      expect(result.code, result.err + result.out).toBe(1);
      const expected = early ? ids.slice(0, 2) : ids;
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual([...expected]);
      expect(f.evidence()).toHaveLength(count + 1);
      const receipt = f.evidence().at(-1)!;
      expect(receipt).toMatchObject({
        repo: repo.name,
        status: "fail",
        meta: {
          mode: "all",
          freeze_seq: expect.any(Number),
          selected_stages: ids,
          skipped_stages: [],
          stages: expected.map((stage, i) => ({
            stage,
            exit_code: [0, 17, 23, 0, 0][i],
            output_sha256: expect.any(String),
          })),
        },
      });
      expect(receipt.meta.blocked_stages ?? []).toEqual([]);
      expect(f.readiness(repo.name)).toMatchObject({ ready: false });
    };
    run(app, false);
    run(app, false, "--isolated");
    f.configure(stages, { fail_fast: false, repos: { app: { fail_fast: true } } });
    run(app, true);
    run(other, false);
    f.configure(stages, { fail_fast: true, repos: { app: { fail_fast: false } } });
    run(app, false);
    run(other, true);
  } finally {
    f.s.cleanup();
  }
}, 45_000);

test("V04/V06 record direct blockers, propagate blocking, and continue independent work after timeout", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(dag, { timeout_ms: 1000 });
    // This fixture changes runtime behavior without changing the candidate or command.
    const configPath = join(f.s.work, ".workbench/workbench.yaml");
    const config = parse(readFileSync(configPath, "utf8"));
    for (const id of ids) config.extensions.stages[id].always = true;
    writeFileSync(configPath, stringify(config));
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    for (const { behavior, blockers, terminated } of [
      {
        behavior: { build: { exit: 17 }, docs: { exit: 19 } },
        blockers: ["build", "docs"],
        terminated: false,
      },
      { behavior: { docs: { exit: 19 } }, blockers: ["docs"], terminated: false },
      { behavior: { build: { sleep: true } }, blockers: ["build"], terminated: true },
    ]) {
      const offset = f.events().length,
        count = f.evidence().length;
      writeFileSync(f.control, JSON.stringify(behavior));
      expect(f.verify(r).code).toBe(1);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
      ).toEqual(["build", "docs", "tail"]);
      expect(f.evidence()).toHaveLength(count + 1);
      const meta = f.evidence().at(-1)!.meta;
      expect(meta.blocked_stages).toEqual([
        { ...blocked("test", ...blockers), duration_ms: 0 },
        { ...blocked("package", "test"), duration_ms: 0 },
      ]);
      expect(meta.stages.map(({ stage }) => stage)).toEqual(["build", "docs", "tail"]);
      if (terminated) expect(JSON.stringify(meta.stages[0])).toMatch(/timeout|timed out/i);
      for (const stage of ["test", "package", ...(terminated ? ["build"] : [])]) {
        const waiver = f.call(
          "ledger",
          "waiver",
          "create",
          "--task",
          selectionTask,
          "--repo",
          r.name,
          "--sha",
          r.head,
          "--stage",
          stage,
          "--reason",
          "Fixture rejects blocked and terminated stages",
        );
        expect(waiver.code, waiver.err + waiver.out).not.toBe(0);
      }
      expect(f.readiness(r.name)).toMatchObject({ ready: false });
    }
    rmSync(f.control);
    const offset = f.events().length;
    f.checkPass(f.verify(r));
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toEqual(ids);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 35_000);

test("V05 excluded intermediate stages satisfy dependencies without propagating failure", () => {
  const f = changeSelectionFixture();
  try {
    f.configure([
      { id: "build" },
      { id: "bridge", dependsOn: ["build"], globs: ["lib/**"] },
      { id: "test", dependsOn: ["bridge"], globs: ["src/**"] },
      { id: "docs", globs: ["docs/**"] },
    ]);
    const r = f.changedRepo();
    f.open([r]);
    writeFileSync(f.control, JSON.stringify({ build: { exit: 19 } }));
    expect(f.verify(r).code).toBe(1);
    expect(f.events().map(({ id }) => id)).toEqual(["build", "test"]);
    const meta = f.evidence().at(-1)!.meta;
    expect(meta).toMatchObject({
      selected_stages: ["build", "test"],
      skipped_stages: [skipped("bridge"), skipped("docs")],
      stages: [
        { stage: "build", exit_code: 19 },
        { stage: "test", exit_code: 0 },
      ],
    });
    expect(meta.blocked_stages ?? []).toEqual([]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);

test("V08 effective dependency and fail_fast changes invalidate only affected repository receipts", () => {
  const f = changeSelectionFixture(["app", "other"]);
  try {
    const stages = ids.map((id) => ({ id }));
    f.configure(stages, { repos: { other: { stages: ["build", "docs"], fail_fast: false } } });
    const app = f.changedRepo();
    const other = f.repo("other", undefined, (dir) => {
      f.write(dir, "change.txt", "candidate");
      return f.commit(dir, "candidate", ["change.txt"]);
    });
    f.open([app, other]);
    f.review(app);
    f.review(other);
    f.checkPass(f.verify(app));
    f.checkPass(f.verify(other));
    const original = f.evidence();
    let policy = original[0].meta.policy_sha256;
    for (const [graph, fail_fast] of [
      [dag, false],
      [dag, true],
    ] as const) {
      f.configure(
        graph.map((stage) => ({ ...stage })),
        { fail_fast, repos: { other: { stages: ["build", "docs"], fail_fast: false } } },
      );
      expect(f.readiness(app.name)).toMatchObject({ ready: false });
      expect(f.readiness(other.name)).toMatchObject({ ready: true });
      expect(f.checkPass(f.verify(other))).toMatchObject({ reused: true });
      expect(f.checkPass(f.verify(app)).reused).not.toBe(true);
      const current = f.evidence().at(-1)!.meta.policy_sha256;
      expect(current).not.toBe(policy);
      policy = current;
      expect(f.readiness(app.name)).toMatchObject({ ready: true });
    }
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("V09 a passing DAG receipt cannot claim a selected stage was blocked and unexecuted", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(dag);
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const restore = f.saveLedger();
    f.checkPass(f.verify(r));
    const authentic = f.evidence().at(-1)!;
    const selection = recordedVerificationSelection(authentic.meta as FullVerificationMeta)!;
    const expectation = {
      selection,
      dependencies: new Map(dag.map(({ id, dependsOn }) => [id, dependsOn ?? []])),
    };
    expect(
      fullVerificationStatus(
        authentic.status,
        authentic.meta as FullVerificationMeta,
        ids,
        authentic.meta.policy_sha256,
        undefined,
        expectation,
      ),
    ).toBe("pass");
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    restore();
    const contradictory = structuredClone(authentic);
    contradictory.meta.blocked_stages = [blocked("test", "build"), blocked("package", "test")];
    contradictory.meta.stages = contradictory.meta.stages.filter(
      ({ stage }) => stage !== "test" && stage !== "package",
    );
    expect(
      fullVerificationStatus(
        contradictory.status,
        contradictory.meta as FullVerificationMeta,
        ids,
        authentic.meta.policy_sha256,
        undefined,
        expectation,
      ),
    ).toBe("fail");
    f.appendReceipt(r, contradictory);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    const count = f.events().length;
    expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
    expect(
      f
        .events()
        .slice(count)
        .map(({ id }) => id),
    ).toEqual(ids);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.checkPass(f.verify(r))).toMatchObject({ reused: true });
  } finally {
    f.s.cleanup();
  }
}, 20_000);
