import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { Ledger } from "../../src/ledger/ledger";
import { finalVerificationWitness } from "../../src/ledger/phase/verification-witness";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { withReadLedger } from "../../src/ui/projections/ledger-reader";
import { task as projectTask } from "../../src/ui/projections/task-projections";
import { selectionTask } from "./change-selection-fixture";
import { incrementalFixture, inherited, type IncrementalReceipt } from "./incremental-fixture";

type Fixture = ReturnType<typeof incrementalFixture>;
type Candidate = ReturnType<Fixture["initial"]>;
type Mutation = (receipt: IncrementalReceipt, source: IncrementalReceipt) => void;

const mutations: [string, Mutation][] = [
  [
    "missing reused marker",
    (r) => {
      delete r.meta.stages[0].reused;
    },
  ],
  [
    "false reused marker",
    (r) => {
      r.meta.stages[0].reused = false;
    },
  ],
  [
    "missing source sha",
    (r) => {
      delete r.meta.stages[0].reused_from_sha;
    },
  ],
  [
    "incorrect source sha",
    (r) => {
      r.meta.stages[0].reused_from_sha = r.sha;
    },
  ],
  [
    "missing source sequence",
    (r) => {
      delete r.meta.stages[0].reused_from_seq;
    },
  ],
  [
    "nonexistent source sequence",
    (r) => {
      r.meta.stages[0].reused_from_seq = 999999;
    },
  ],
  [
    "non-verification source",
    (r) => {
      r.meta.stages[0].reused_from_seq = 1;
    },
  ],
  [
    "missing selected stage",
    (r) => {
      r.meta.stages.shift();
    },
  ],
  [
    "duplicate selected stage",
    (r) => {
      r.meta.stages.splice(1, 0, structuredClone(r.meta.stages[0]));
    },
  ],
];

function appendSource(
  f: Fixture,
  r: Candidate,
  source: IncrementalReceipt,
  change: "branch" | "repo" | "stage" | "failed" | "inherited" | "task",
) {
  const meta = structuredClone(source.meta);
  let status = source.status;
  if (change === "stage") meta.stages = meta.stages.filter(({ stage }) => stage !== "stageA");
  if (change === "failed") {
    meta.stages[0].exit_code = 19;
    status = "fail";
  }
  if (change === "inherited") {
    Object.assign(meta.stages[0], { reused: true, reused_from_sha: source.sha, reused_from_seq: source.seq });
  }
  if (change === "task") meta.review_task_id = "another-task";
  const ledger = new Ledger(f.s.work);
  try {
    return ledger.db.transaction(() =>
      appendEventInTx(ledger.db, {
        task_id: selectionTask,
        event_type: "EVIDENCE_CAPTURED",
        actor: "tool",
        repo: change === "repo" ? "another-repo" : r.name,
        branch: change === "branch" ? "another-branch" : r.branch,
        sha: source.sha,
        payload: { kind: "verify", status, source: "tool", summary: source.summary, meta },
      }),
    )();
  } finally {
    ledger.closeDb();
  }
}

test("T10 independent malformed source references reject readiness, close and whole-receipt reuse", () => {
  const f = incrementalFixture();
  try {
    const candidate = f.initial();
    f.review(candidate);
    const source = f.run(candidate, ["stageA", "stageB", "smoke"]).receipt;
    f.makeCandidate(candidate, "b/one.txt", "second candidate");
    f.review(candidate);
    const restore = f.saveLedger();
    const authentic = f.run(candidate, ["stageB", "smoke"]).receipt;
    inherited(authentic, "stageA", source);
    const project = () =>
      withReadLedger(realpathSync(f.s.work), (ledger) => projectTask(ledger, selectionTask));
    const witness = () => {
      const ledger = new Ledger(f.s.work);
      try {
        return finalVerificationWitness(
          ledger,
          selectionTask,
          ledger.getTaskRepos(selectionTask)[0],
          candidate.dir,
          candidate.head,
          Number(authentic.meta.freeze_seq),
        );
      } finally {
        ledger.closeDb();
      }
    };
    expect(witness()).toBe(authentic.seq);
    expect(f.readiness(candidate.name)).toMatchObject({ ready: true });
    expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: true });
    expect(project().verification).toContainEqual(
      expect.objectContaining({
        seq: authentic.seq,
        stage: "stageA",
        reused_from_sha: source.sha,
        reused_from_seq: source.seq,
      }),
    );
    const cases: [string, Mutation][] = [
      ...mutations,
      [
        "source sequence equal to receipt",
        (receipt) => {
          receipt.meta.stages[0].reused_from_seq = receipt.seq;
        },
      ],
      [
        "mismatched source execution proof",
        (receipt) => {
          Object.assign(receipt.meta.stages[0], { incremental_execution_sha256: "a".repeat(64) });
        },
      ],
      [
        "superseded original pass",
        (_receipt, original) => {
          appendSource(f, candidate, original, "failed");
        },
      ],
      ...(["branch", "repo", "stage", "failed", "inherited", "task"] as const).map(
        (kind): [string, Mutation] => [
          kind + " source",
          (receipt, original) => {
            receipt.meta.stages[0].reused_from_seq = appendSource(f, candidate, original, kind).seq;
          },
        ],
      ),
    ];
    for (const [label, mutate] of cases) {
      restore();
      const malformed = structuredClone(authentic);
      mutate(malformed, source);
      f.appendReceipt(candidate, malformed);
      expect(witness(), label).toBeUndefined();
      expect(f.readiness(candidate.name), label).toMatchObject({ ready: false });
      expect(project().readiness?.attachments[0]?.result, label).toMatchObject({ ready: false });
      const rejected = f.call("ledger", "close", selectionTask);
      expect(rejected.code, label).not.toBe(0);
      expect(f.ledger("status", "--task", selectionTask, "--json").task.status).toBe("OPEN");
      const offset = f.events().length;
      expect(f.checkPass(f.verify(candidate, "--mode", "all")).reused, label).not.toBe(true);
      expect(
        f
          .events()
          .slice(offset)
          .map(({ id }) => id),
        label,
      ).toEqual(expect.arrayContaining(["stageB", "smoke"]));
      expect(f.readiness(candidate.name), label).toMatchObject({ ready: true });
      expect(project().readiness?.attachments[0]?.result).toMatchObject({ ready: true });
    }
  } finally {
    f.s.cleanup();
  }
}, 120_000);
