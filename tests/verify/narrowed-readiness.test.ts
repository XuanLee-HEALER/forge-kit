import { expect, test } from "bun:test";
import { Ledger } from "../../src/ledger/ledger";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { finalVerificationWitness } from "../../src/ledger/phase/verification-witness";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, type IncrementalReceipt } from "./incremental-fixture";

const stages = [
  { id: "stageA", globs: ["a/**"], inputs: ["input.txt"] },
  { id: "stageB", globs: ["b/**"] },
  { id: "smoke", always: true },
  { id: "unselected", globs: ["never/**"] },
];
const reason = "Validated by fixture report #42";
type Fixture = ReturnType<typeof incrementalFixture>;
type Candidate = ReturnType<Fixture["initial"]>;
type Narrowed = { id: string; reason: string; prior_pass_seq?: number; prior_pass_sha?: string };

function narrowed(receipt: IncrementalReceipt): Narrowed[] {
  return receipt.meta.narrowed_stages as Narrowed[];
}

function skip(f: Fixture, r: Candidate, ...ids: string[]) {
  const offset = f.events().length;
  f.verify(r, "--mode", "all", ...ids.flatMap((id) => ["--narrow-stage", id + "=" + reason]));
  const receipt = f.evidence().at(-1)!;
  expect(receipt.sha).toBe(r.head);
  expect(narrowed(receipt).map(({ id, reason: why }) => [id, why])).toEqual(ids.map((id) => [id, reason]));
  for (const id of ids) {
    expect(
      f
        .events()
        .slice(offset)
        .map((event) => event.id),
    ).not.toContain(id);
    expect(receipt.meta.stages.map((row) => row.stage)).not.toContain(id);
  }
  expect(
    f
      .events()
      .slice(offset)
      .map((event) => event.id),
  ).toContain("smoke");
  return receipt;
}

function witness(f: Fixture, r: Candidate, receipt: IncrementalReceipt) {
  const db = new Ledger(f.s.work);
  try {
    return finalVerificationWitness(
      db,
      selectionTask,
      db.getTaskRepos(selectionTask)[0],
      r.dir,
      r.head,
      Number(receipt.meta.freeze_seq),
    );
  } finally {
    db.closeDb();
  }
}

function reject(f: Fixture, r: Candidate, receipt: IncrementalReceipt, label: string) {
  expect(witness(f, r, receipt), label).toBeUndefined();
  expect(f.readiness(r.name).ready, label).toBe(false);
  expect(f.call("ledger", "close", selectionTask).code, label).not.toBe(0);
  expect(f.ledger("status", "--task", selectionTask, "--json").task.status).toBe("OPEN");
}

test("T13 narrowing validates arguments before any execution and records multiple real skips", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    for (const args of [
      ["stageA"],
      ["=report"],
      ["stageA="],
      ["stageA=   "],
      ["unknown=report"],
      ["unselected=report"],
      ["smoke=report"],
      ["stageA=report", "stageA=other report"],
    ]) {
      expect(
        f.verify(r, "--mode", "all", ...args.flatMap((arg) => ["--narrow-stage", arg])).code,
        args.join(","),
      ).not.toBe(0);
      expect(f.events()).toEqual([]);
    }
    const receipt = skip(f, r, "stageA", "stageB");
    expect(narrowed(receipt)).toHaveLength(2);
    reject(f, r, receipt, "no prior pass");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T14 unsupported narrowing cannot serve as a prior pass either at the same head or across commits", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    f.review(r);
    for (let iteration = 0; iteration < 3; iteration++) {
      if (iteration === 2) {
        f.makeCandidate(r, "outside.txt", "next candidate");
        f.review(r);
      }
      const receipt = skip(f, r, "stageA");
      expect(narrowed(receipt)[0]).not.toHaveProperty("prior_pass_seq");
      expect(narrowed(receipt)[0]).not.toHaveProperty("prior_pass_sha");
      reject(f, r, receipt, "no real stage A");
    }
    const offset = f.events().length;
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(
      f
        .events()
        .slice(offset)
        .map((event) => event.id),
    ).toContain("stageA");
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.ledger("close", selectionTask).task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T15 supported narrowing references real original evidence until a causal input or policy changes", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    f.review(r);
    const source = f.run(r, ["stageA", "stageB", "smoke"]).receipt;
    f.makeCandidate(r, "b/one.txt", "new B");
    f.review(r);
    const offset = f.events().length;
    const receipt = skip(f, r, "stageA");
    expect(
      f
        .events()
        .slice(offset)
        .map(({ id }) => id),
    ).toContain("stageB");
    expect(narrowed(receipt)[0]).toMatchObject({ prior_pass_seq: source.seq, prior_pass_sha: source.sha });
    expect(witness(f, r, receipt)).toBe(receipt.seq);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    f.makeCandidate(r, "input.txt", "new causal input");
    f.review(r);
    reject(f, r, skip(f, r, "stageA"), "causal input changed");
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    f.edit(({ extensions }) => {
      extensions.stages.stageA.when_globs = ["a/**", "other/**"];
    });
    reject(f, r, skip(f, r, "stageA"), "stage policy changed");
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.ledger("close", selectionTask).task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 60_000);

type Mutation = (receipt: IncrementalReceipt, original: IncrementalReceipt) => void;
const mutations: [string, Mutation][] = [
  [
    "missing SHA",
    (r) => {
      delete narrowed(r)[0].prior_pass_sha;
    },
  ],
  [
    "missing sequence",
    (r) => {
      delete narrowed(r)[0].prior_pass_seq;
    },
  ],
  [
    "wrong SHA",
    (r) => {
      narrowed(r)[0].prior_pass_sha = r.sha;
    },
  ],
  [
    "unknown sequence",
    (r) => {
      narrowed(r)[0].prior_pass_seq = 999999;
    },
  ],
  [
    "no source",
    (r) => {
      delete narrowed(r)[0].prior_pass_sha;
      delete narrowed(r)[0].prior_pass_seq;
    },
  ],
  [
    "unselected ID",
    (r) => {
      narrowed(r)[0].id = "unselected";
    },
  ],
  [
    "duplicate real execution",
    (r, source) => {
      r.meta.stages.unshift(source.meta.stages[0]);
    },
  ],
  [
    "duplicate reuse",
    (r, source) => {
      r.meta.stages.unshift({
        ...source.meta.stages[0],
        reused: true,
        reused_from_seq: source.seq,
        reused_from_sha: source.sha,
      });
    },
  ],
];

test("T16 invalid narrowing proofs and sources cannot satisfy receipt, readiness or close", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(stages);
    f.review(r);
    const source = f.run(r, ["stageA", "stageB", "smoke"]).receipt;
    f.makeCandidate(r, "b/one.txt", "new B");
    f.review(r);
    const restore = f.saveLedger();
    const authentic = skip(f, r, "stageA");
    expect(witness(f, r, authentic)).toBe(authentic.seq);
    expect(f.readiness(r.name).ready).toBe(true);
    for (const [label, mutate] of mutations) {
      restore();
      const invalid = structuredClone(authentic);
      mutate(invalid, source);
      f.appendReceipt(r, invalid);
      reject(f, r, invalid, label);
    }
    for (const label of [
      "task",
      "repo",
      "branch",
      "plan",
      "freeze",
      "stage",
      "failed",
      "reused",
      "narrowed",
      "policy",
      "input",
    ]) {
      restore();
      const altered = structuredClone(source);
      const meta = altered.meta;
      if (label === "plan") meta.verification_profile = "another";
      if (label === "freeze") meta.freeze_seq = Number(meta.freeze_seq) - 1;
      if (label === "stage") meta.stages.shift();
      if (label === "failed") {
        meta.stages[0].exit_code = 19;
        altered.status = "fail";
      }
      if (label === "reused")
        Object.assign(meta.stages[0], {
          reused: true,
          reused_from_seq: source.seq,
          reused_from_sha: source.sha,
        });
      if (label === "narrowed") {
        meta.stages.shift();
        meta.narrowed_stages = [{ id: "stageA", reason }];
      }
      if (label === "policy") Object.assign(meta.stages[0], { incremental_policy_sha256: "a".repeat(64) });
      if (label === "input") Object.assign(meta.stages[0], { incremental_execution_sha256: "b".repeat(64) });
      if (label === "task") meta.review_task_id = "another-task";
      const db = new Ledger(f.s.work);
      let seq: number;
      try {
        seq = db.db.transaction(() =>
          appendEventInTx(db.db, {
            task_id: selectionTask,
            event_type: "EVIDENCE_CAPTURED",
            actor: "tool",
            repo: label === "repo" ? "another-repo" : r.name,
            branch: label === "branch" ? "another-branch" : r.branch,
            sha: source.sha,
            payload: {
              kind: "verify",
              source: "tool",
              status: altered.status,
              summary: altered.summary,
              meta,
            },
          }),
        )().seq;
      } finally {
        db.closeDb();
      }
      const invalid = structuredClone(authentic);
      narrowed(invalid)[0].prior_pass_seq = seq;
      f.appendReceipt(r, invalid);
      reject(f, r, invalid, label);
    }
    restore();
    f.checkPass(f.verify(r, "--mode", "all"));
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(f.ledger("close", selectionTask).task.status).toBe("CLOSED");
  } finally {
    f.s.cleanup();
  }
}, 120_000);
