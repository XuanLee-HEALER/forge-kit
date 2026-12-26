import { expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verificationReuseKey } from "../../src/verify/receipts/verification-reuse";
import { sha256Hex } from "../../src/shared/hash";
import {
  assertManifest,
  changeSelectionFixture,
  type SelectionMetadata,
  selectionTask,
  skipped,
} from "./change-selection-fixture";

const mixed = [
  { id: "zAlways" },
  { id: "ySkip", globs: ["docs/**"] },
  { id: "bMatch", globs: ["src/**", "src/*.ts"] },
  { id: "aSkip", globs: ["lib/**"] },
  { id: "aAlways" },
];
const selection = {
  selected_stages: ["zAlways", "bMatch", "aAlways"],
  skipped_stages: [skipped("ySkip"), skipped("aSkip")],
};
const none = [
  { id: "zSkip", globs: ["docs/**"] },
  { id: "aSkip", globs: ["lib/**"] },
];

test("C04 records a complete ordered partition on default all, explicit all, and all skipped", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(mixed);
    const r = f.changedRepo();
    f.open([r]);
    f.checkPass(f.verify(r));
    expect(f.evidence().at(-1)?.meta).toMatchObject(selection);
    expect(f.events().map(({ id }) => id)).toEqual(selection.selected_stages);

    f.configure(mixed, { timeout_ms: 4321 });
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(f.evidence().at(-1)?.meta).toMatchObject(selection);
    expect(f.events().map(({ id }) => id)).toEqual([
      ...selection.selected_stages,
      ...selection.selected_stages,
    ]);
    expect(f.readiness(r.name)).toMatchObject({ ready: false, verification_hints: [] });
    expect(f.readiness(r.name).missing.join("\n")).toMatch(/review/i);
    f.review(r);
    expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });

    f.configure(none);
    const start = f.events();
    const output = f.checkPass(f.verify(r));
    expect(output).toMatchObject({ ok: true, results: [] });
    expect(f.evidence().at(-1)).toMatchObject({
      status: "pass",
      meta: { selected_stages: [], skipped_stages: none.map(({ id }) => skipped(id)), stages: [] },
    });
    expect(f.events()).toEqual(start);
    expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
    const history = f.evidence();
    expect(f.checkPass(f.verify(r, "--mode", "all"))).toMatchObject({ reused: true });
    expect(f.evidence()).toEqual(history);
    expect(f.events()).toEqual(start);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

const falseClaims: [string, (meta: SelectionMetadata) => void][] = [
  [
    "a contradictory blocked stage",
    (meta) => {
      meta.blocked_stages = [{ id: "bMatch", reason: "dependency_failed", blocked_by: ["zAlways"] }];
    },
  ],
  [
    "a stage termination reported as pass",
    (meta) => {
      Object.assign(meta.stages[1], { termination: "Verification timed out after 1000 ms" });
    },
  ],
  [
    "a fabricated waiver on a failed stage",
    (meta) => {
      Object.assign(meta.stages[1], {
        exit_code: 17,
        waiver_id: "bw-9999-abcd",
        waiver_approval_seq: 9999,
        targeted_seq: 9998,
      });
    },
  ],

  [
    "actual match reported as skipped",
    (meta) => {
      meta.selected_stages.splice(1, 1);
      meta.skipped_stages.splice(1, 0, skipped("bMatch"));
      meta.stages.splice(1, 1);
    },
  ],
  [
    "invented skip reason",
    (meta) => {
      meta.skipped_stages[0].reason = "operator_choice";
    },
  ],
  [
    "missing skip",
    (meta) => {
      meta.skipped_stages.pop();
    },
  ],
  [
    "duplicate selection",
    (meta) => {
      meta.selected_stages.push(meta.selected_stages[0]);
    },
  ],
  [
    "skip order changed",
    (meta) => {
      meta.skipped_stages.reverse();
    },
  ],
  [
    "selection order changed",
    (meta) => {
      meta.selected_stages.reverse();
    },
  ],
  [
    "selected execution order changed",
    (meta) => {
      meta.stages.reverse();
    },
  ],
  [
    "selected execution failed",
    (meta) => {
      meta.stages[1].exit_code = 11;
    },
  ],
  [
    "selected execution evidence missing",
    (meta) => {
      meta.stages.splice(1, 1);
    },
  ],
  [
    "legacy receipt missing the selection and change-set binding",
    (meta) => {
      for (const key of Object.keys(meta)) {
        if (key === "selected_stages" || key === "skipped_stages" || /change|base/i.test(key))
          delete meta[key];
      }
      // The previous release's reuse key did not incorporate the base or change-set contents.
      meta.reuse_key = "0".repeat(64);
    },
  ],
];

for (const [label, corrupt] of falseClaims) {
  test("C05 readiness and reuse reject a receipt with " + label, () => {
    const f = changeSelectionFixture();
    try {
      f.configure(mixed);
      const r = f.changedRepo();
      f.open([r]);
      f.review(r);
      const restore = f.saveLedger();
      f.checkPass(f.verify(r));
      const authentic = f.evidence().at(-1)!;
      expect(f.readiness(r.name)).toMatchObject({ ready: true });
      restore();
      const invalid = structuredClone(authentic);
      corrupt(invalid.meta);
      f.appendReceipt(r, invalid);
      const before = f.evidence();
      expect(before).toHaveLength(1);
      expect(f.readiness(r.name)).toMatchObject({ ready: false });
      expect(f.readiness(r.name).missing.join("\n")).toMatch(/verif/i);
      expect(f.evidence()).toEqual(before);

      const count = f.events().length;
      const fresh = f.checkPass(f.verify(r, "--mode", "all"));
      expect(fresh.reused).not.toBe(true);
      expect(
        f
          .events()
          .slice(count)
          .map(({ id }) => id),
      ).toEqual(selection.selected_stages);
      expect(f.evidence()).toHaveLength(2);
      expect(f.evidence().at(-1)?.meta).toMatchObject(selection);
      expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
      expect(f.checkPass(f.verify(r))).toMatchObject({ reused: true });
      expect(f.evidence()).toHaveLength(2);
    } finally {
      f.s.cleanup();
    }
  }, 30_000);
}

test("C05 missing stage configuration and failed preparation cannot create an all-skipped pass", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.changedRepo();
    f.open([r]);
    const noStages = f.verify(r);
    expect(noStages.code).not.toBe(0);
    expect(noStages.err + noStages.out).toMatch(/no .*verification stages|missing .*verification stage/i);
    expect(f.events()).toEqual([]);
    expect(f.evidence().filter(({ status }) => status === "pass")).toEqual([]);
    f.configure(none, { environment: "isolated", prepare: ["prepare"] });
    writeFileSync(f.readyFlag, "fail");
    const failed = f.verify(r);
    expect(failed.code).not.toBe(0);
    expect(failed.err + failed.out).toMatch(/prepare/i);
    expect(f.events().map(({ id }) => id)).toEqual(["prepare"]);
    expect(f.evidence().filter(({ status }) => status === "pass")).toEqual([]);
    rmSync(f.readyFlag);
    f.checkPass(f.verify(r));
    expect(f.events().map(({ id }) => id)).toEqual(["prepare", "prepare"]);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "pass",
      meta: { selected_stages: [], skipped_stages: none.map(({ id }) => skipped(id)), stages: [] },
    });
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C07 binds unchanged candidates to the base SHA even when the file list is identical", () => {
  const f = changeSelectionFixture();
  try {
    f.configure([{ id: "always" }, { id: "onlyFirstBase", globs: ["base-only.txt"] }]);
    let baseSameTree = "";
    let baseDifferentTree = "";
    const r = f.repo("app", undefined, (dir) => {
      baseSameTree = f.commit(dir, "same baseline tree with another SHA");
      f.write(dir, "base-only.txt", "intermediate");
      baseDifferentTree = f.commit(dir, "change baseline tree", ["base-only.txt"]);
      f.write(dir, "candidate.txt", "head");
      return f.commit(dir, "candidate", ["candidate.txt"]);
    });
    f.open([r]);
    f.review(r);
    f.checkPass(f.verify(r));
    const first = f.evidence().at(-1)!;
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.checkPass(f.verify(r))).toMatchObject({ reused: true });
    expect(f.evidence()).toEqual([first]);
    expect(f.events().map(({ id }) => id)).toEqual(["always", "onlyFirstBase"]);
    assertManifest(f.events()[0], r, "base-only.txt\ncandidate.txt\n");

    f.replaceBase(r.name, baseSameTree);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
    const sameChanges = f.evidence().at(-1)!;
    expect(sameChanges.meta.reuse_key).not.toBe(first.meta.reuse_key);
    expect(sameChanges.meta.policy_sha256).toBe(first.meta.policy_sha256);
    assertManifest(f.events()[2], { ...r, base: baseSameTree }, "base-only.txt\ncandidate.txt\n");

    f.replaceBase(r.name, baseDifferentTree);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
    const differentChanges = f.evidence().at(-1)!;
    expect(differentChanges.meta.reuse_key).not.toBe(sameChanges.meta.reuse_key);
    expect(differentChanges.meta).toMatchObject({
      selected_stages: ["always"],
      skipped_stages: [skipped("onlyFirstBase")],
    });
    expect(f.events().map(({ id }) => id)).toEqual([
      "always",
      "onlyFirstBase",
      "always",
      "onlyFirstBase",
      "always",
    ]);
    assertManifest(f.events()[4], { ...r, base: baseDifferentTree }, "candidate.txt\n");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C07 an old unconditional receipt stays readable and has no authority to reuse the execution", () => {
  const f = changeSelectionFixture();
  try {
    f.configure([{ id: "always" }]);
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const restore = f.saveLedger();
    f.checkPass(f.verify(r));
    const legacy = f.evidence().at(-1)!;
    restore();
    for (const key of [
      "base_sha",
      "changed_files_sha256",
      "selected_stages",
      "skipped_stages",
      "reuse_key",
    ]) {
      delete legacy.meta[key];
    }
    f.appendReceipt(r, legacy);
    const history = f.evidence();
    expect(history).toMatchObject([{ status: "pass", meta: { policy_sha256: legacy.meta.policy_sha256 } }]);
    const executions = f.events().length;
    expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
    expect(
      f
        .events()
        .slice(executions)
        .map(({ id }) => id),
    ).toEqual(["always"]);
    expect(f.evidence().slice(0, 1)).toEqual(history);
    expect(f.evidence().at(-1)?.meta.policy_sha256).toBe(legacy.meta.policy_sha256);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 25_000);

test("C07 the canonical change-list bytes independently contribute to the reuse key", () => {
  const bound = { repo: "app", base: "1".repeat(40), head: "2".repeat(40) };
  const key = (contents: string) =>
    verificationReuseKey("3".repeat(64), { ...bound, sha256: sha256Hex(contents) }, false, {});
  expect(key("src/one.ts\n")).toBe(key("src/one.ts\n"));
  expect(key("src/one.ts\n")).not.toBe(key("src/two.ts\n"));
  expect(key("src/one.ts\n")).not.toBe(key(""));
});

test("C07 adding, editing and removing a condition changes only the effective policy identity", () => {
  const f = changeSelectionFixture();
  try {
    const always = [{ id: "always" }];
    f.configure(always);
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    f.checkPass(f.verify(r));
    const historical = f.evidence().at(-1)!;
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    const policies = [historical.meta.policy_sha256];
    for (const globs of [["src/**"], ["src/*.ts"]]) {
      f.configure([{ id: "always", globs }]);
      expect(f.readiness(r.name)).toMatchObject({ ready: false });
      expect(f.checkPass(f.verify(r)).reused).not.toBe(true);
      const changed = f.evidence().at(-1)!;
      policies.push(changed.meta.policy_sha256);
      expect(changed.meta).toMatchObject({ selected_stages: ["always"], skipped_stages: [] });
      expect(f.readiness(r.name)).toMatchObject({ ready: true });
    }
    expect(new Set(policies).size).toBe(3);
    f.configure(always);
    const restored = f.checkPass(f.verify(r));
    const receipts = f.evidence();
    const accepted = restored.reused
      ? receipts.find(({ seq }) => seq === restored.receipt_seq)
      : receipts.at(-1);
    expect(accepted?.meta.policy_sha256).toBe(historical.meta.policy_sha256);
    expect(f.evidence()[0]).toEqual(historical);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C08 targeted verification retains exit and evidence scope; frozen drift still blocks all-skipped readiness", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(none);
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const mark = join(f.s.root, "targeted-ran");
    const targeted = (exit: number) =>
      f.verify(
        r,
        "--kind",
        "test",
        "--",
        "bun",
        "-e",
        `await Bun.write(${JSON.stringify(mark)}, "called"); process.exit(${exit});`,
      );
    expect(targeted(19).code).toBe(1);
    expect(existsSync(mark)).toBe(true);
    expect(f.events()).toEqual([]);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    f.checkPass(targeted(0));
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    f.checkPass(f.verify(r));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    const relativeScope = ".workbench/specs/" + selectionTask + "/scope.md";
    const original = f.s.read(relativeScope);
    f.s.privateFile(relativeScope, original + "\nunapproved edit\n");
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    const blocked = f.verify(r);
    expect(blocked.code).not.toBe(0);
    expect(blocked.err + blocked.out).toMatch(/frozen specification|spec drift/i);
    f.s.privateFile(relativeScope, original);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.events()).toEqual([]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C08 missing review and a pending waiver separately block readiness after selection", () => {
  const f = changeSelectionFixture();
  try {
    f.configure(none);
    const r = f.changedRepo();
    f.open([r]);
    f.checkPass(f.verify(r));
    const missing = f.readiness(r.name);
    expect(missing).toMatchObject({ ready: false, verification_hints: [] });
    expect(missing.missing).toHaveLength(1);
    expect(missing.missing[0]).toMatch(/review/i);
    f.review(r);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });

    f.configure([{ id: "baseline", globs: ["src/**"] }, ...none]);
    writeFileSync(f.control, JSON.stringify({ id: "baseline", exit: 19 }));
    const failure = f.verify(r);
    expect(failure.code).toBe(1);
    expect(f.evidence().at(-1)).toMatchObject({
      status: "fail",
      meta: { selected_stages: ["baseline"], stages: [{ stage: "baseline", exit_code: 19 }] },
    });
    const waiver = f.ledger(
      "waiver",
      "create",
      "--task",
      selectionTask,
      "--repo",
      r.name,
      "--sha",
      r.head,
      "--stage",
      "baseline",
      "--reason",
      "Exercise the approval gate after a selected check failed",
    );
    expect(waiver).toMatchObject({ status: "PENDING" });
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    expect(f.verify(r).code).toBe(1);
    expect(f.events().map(({ id }) => id)).toEqual(["baseline", "baseline"]);
    rmSync(f.control);
    f.checkPass(f.verify(r));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 25_000);
