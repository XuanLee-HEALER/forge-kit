import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { snapshot } from "../helpers/ledger-snapshot";
import { withReviewDelivery } from "../helpers/review-delivery";
import { refusal, success } from "../helpers/lifecycle-fixture";

const timeout = 60_000;
const reason = "Only fixture prose changed after the observed result";
const configPath = ".workbench/workbench.yaml";
const verifyGap = /missing completed verification|latest verify failed/i;
const reviewGap = /review|quality|comments/i;
const freezeGap = /frozen|freeze|drift/i;
const ancestryGap = /ancestor|range|commit|object|same/i;
const policyGap = /policy|stages|verification/i;
const sourceGap = /source|origin|pass|receipt|verification|freeze|floor/i;

type Fixture = Parameters<Parameters<typeof withReviewDelivery>[0]>[0];

interface Advancement {
  seq: number;
  task_id: string;
  repo: string;
  branch: string;
  sha: string;
  kind: string;
  carried_from_sha: string;
  carried_from_seq: number;
  root_receipt_seq: number;
  freeze_seq: number;
  policy: unknown;
  reason: string;
  check_seq: number;
  diff_files: string[];
  diff_stat: Record<string, number>;
  valid?: boolean;
  accepted?: boolean;
  invalid_reason?: string;
}

interface LedgerEvent {
  seq: number;
  event_type: string;
  sha: string | null;
  payload_json: string;
}

function events(f: Fixture): LedgerEvent[] {
  return f.status().events;
}

function receipts(f: Fixture, kind: string, sha?: string) {
  return events(f)
    .filter((event) => event.event_type === "EVIDENCE_CAPTURED" && (sha === undefined || event.sha === sha))
    .map((event) => ({ ...event, receipt: JSON.parse(event.payload_json) }))
    .filter((event) => event.receipt.kind === kind);
}

function verificationConfig(f: Fixture, patch: Record<string, unknown>) {
  const config = parse(f.s.read(configPath));
  Object.assign(config.extensions.verification, patch);
  f.s.privateFile(configPath, stringify(config));
}

function record(f: Fixture, kind: string, status: string, sha?: string) {
  return f.ledger(
    "record",
    f.task,
    "--repo",
    "app",
    "--branch",
    "main",
    "--kind",
    kind,
    "--status",
    status,
    "--summary",
    "Fixture observation",
    ...(sha ? ["--sha", sha] : []),
  );
}

function advance(f: Fixture, from: string, options: string[] = [], json = true) {
  return f.s.run([
    f.s.forge,
    "ledger",
    "advance",
    f.task,
    "--from",
    from,
    "--reason",
    reason,
    ...(json ? ["--json"] : []),
    ...options,
  ]);
}

function accepted(f: Fixture, from: string, options = ["--kind", "verify"]): Advancement[] {
  return success(advance(f, from, options));
}

function rejects(f: Fixture, diagnostic: RegExp, run: () => ReturnType<typeof advance>) {
  const before = snapshot(f.s.work);
  const result = run();
  refusal(result, diagnostic);
  expect(snapshot(f.s.work)).toEqual(before);
  return result;
}

function readiness(f: Fixture) {
  const result = f.s.run([f.s.forge, "ledger", "readiness", f.task, "--json"]);
  expect(result.out, result.err).not.toBe("");
  const view = JSON.parse(result.out) as {
    ready: boolean;
    missing: string[];
    required_evidence: { kind: string; status: string }[];
    evidence_advancements?: Advancement[];
  };
  expect(result.code, result.out + result.err).toBe(view.ready ? 0 : 1);
  return view;
}

function invalid(f: Fixture, row: Advancement, diagnostic: RegExp) {
  const view = readiness(f);
  const entry = view.evidence_advancements?.find((entry) => entry.seq === row.seq);
  expect(entry).toMatchObject({
    sha: row.sha,
    carried_from_sha: row.carried_from_sha,
    root_receipt_seq: row.root_receipt_seq,
    valid: false,
  });
  expect(entry?.invalid_reason).toMatch(diagnostic);
  return view;
}

function verifyFail(f: Fixture) {
  writeFileSync(f.failureFlag, "");
  try {
    const result = f.runVerify();
    expect(result.code, result.out + result.err).toBe(1);
    expect(JSON.parse(result.out)).toMatchObject({
      ok: false,
      results: [
        { stage: "smoke", exit_code: 0 },
        { stage: "check", exit_code: 23 },
      ],
    });
  } finally {
    rmSync(f.failureFlag);
  }
}

function withCandidate(
  run: (f: Fixture, h1: string, h2: string) => void,
  options: {
    beforeVerify?: (f: Fixture, h1: string) => void;
    review?: boolean;
    verify?: boolean;
    freeze?: boolean;
  } = {},
) {
  withReviewDelivery(
    (f) => {
      const h1 = f.change("first candidate");
      options.beforeVerify?.(f, h1);
      if (options.verify !== false) f.verify();
      if (options.review !== false) f.native(f.base, h1);
      const h2 = f.change("second candidate");
      if (options.review !== false) f.native(h1, h2);
      run(f, h1, h2);
    },
    { skipFreeze: options.freeze === false, controlledVerification: true },
  );
}

test(
  "A01 advances one verified kind, keeps the original receipt and ignores unrelated events",
  () => {
    withCandidate(
      (f, h1, h2) => {
        const before = readiness(f);
        expect(before.missing.join("\n")).toMatch(verifyGap);
        expect(before.required_evidence).toContainEqual(
          expect.objectContaining({ kind: "staging", status: "missing" }),
        );
        const allBefore = events(f);
        const root = receipts(f, "verify", h1);
        expect(root).toHaveLength(1);
        const freeze = f.status().spec.freeze_seq;
        expect(root[0].receipt).toMatchObject({
          source: "tool",
          status: "pass",
          meta: { mode: "all", freeze_seq: freeze, stages: [{ stage: "smoke" }, { stage: "check" }] },
        });
        expect(root[0].receipt.meta.policy_sha256).toMatch(/^[a-f0-9]{64}$/);
        const rows = accepted(f, h1);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          task_id: f.task,
          repo: "app",
          branch: "main",
          sha: h2,
          kind: "verify",
          reason,
          carried_from_sha: h1,
          carried_from_seq: root[0].seq,
          root_receipt_seq: root[0].seq,
          check_seq: allBefore.at(-1)?.seq,
          freeze_seq: freeze,
          diff_files: ["revision.txt"],
        });
        expect(rows[0].policy).toBeDefined();
        const written = events(f);
        expect(written.slice(0, allBefore.length)).toEqual(allBefore);
        expect(written).toHaveLength(allBefore.length + 1);
        const after = readiness(f);
        expect(after.required_evidence).toEqual(before.required_evidence);
        expect(after.missing).toEqual(before.missing.filter((entry) => !verifyGap.test(entry)));
        expect(after.evidence_advancements).toContainEqual(
          expect.objectContaining({ seq: rows[0].seq, valid: true, accepted: true }),
        );
        expect(receipts(f, "verify")).toEqual(root);
        expect(f.remote()).toBe(f.base);
        record(f, "note", "info");
        expect(readiness(f)).toEqual(after);
      },
      { beforeVerify: (f) => verificationConfig(f, { required_evidence: ["staging"] }) },
    );
  },
  timeout,
);

test(
  "A01/A02 deduplicates mixed kinds and rejects stale sequences without writing",
  () => {
    const kinds = ["verify", "manual", "fat", "staging", "staging"];
    withCandidate(
      (f, h1, h2) => {
        const before = events(f).at(-1)!.seq;
        record(f, "note", "info");
        const current = events(f).at(-1)!.seq;
        expect(current).toBeGreaterThan(before);
        const selection = [
          "--repo",
          "app",
          "--branch",
          "main",
          "--to",
          h2,
          ...kinds.flatMap((kind) => ["--kind", kind]),
        ];
        rejects(f, /seq|recheck/i, () => advance(f, h1, [...selection, "--check-seq", String(before)]));
        const rows = accepted(f, h1, [...selection, "--check-seq", String(current)]);
        expect(rows.map((row) => row.kind).sort()).toEqual(["fat", "manual", "staging", "verify"]);
        for (const row of rows) {
          const source = receipts(f, row.kind, h1).at(-1)!;
          expect(row).toMatchObject({
            sha: h2,
            check_seq: current,
            carried_from_sha: h1,
            root_receipt_seq: source.seq,
            carried_from_seq: source.seq,
          });
        }
        expect(readiness(f)).toMatchObject({ ready: true, missing: [] });
      },
      {
        beforeVerify: (f, h1) => {
          verificationConfig(f, { required_evidence: ["fat", "staging"] });
          for (const kind of ["manual", "fat", "staging"]) record(f, kind, "pass", h1);
        },
      },
    );
  },
  timeout,
);

test(
  "A01 text reports the same source, target, reason and sequence as the persisted record",
  () => {
    withCandidate((f, h1, h2) => {
      const result = advance(f, h1, ["--kind", "verify"], false);
      expect(result.code, result.out + result.err).toBe(0);
      const row = readiness(f).evidence_advancements?.[0];
      expect(row).toMatchObject({ sha: h2, carried_from_sha: h1, kind: "verify", reason, valid: true });
      for (const token of [h1, h2, "verify", reason, String(row?.root_receipt_seq)])
        expect(result.out).toContain(token);
    });
  },
  timeout,
);

test(
  "A02 rejects unsupported, unbound and mixed kinds atomically, then accepts a valid request",
  () => {
    withCandidate((f, h1) => {
      record(f, "manual", "pass");
      for (const kind of ["review", "unconfigured", "push", "approval", "deploy"]) {
        rejects(f, new RegExp(kind, "i"), () => advance(f, h1, ["--kind", kind]));
      }
      rejects(f, /manual|binding|source/i, () => advance(f, h1, ["--kind", "verify", "--kind", "manual"]));
      rejects(f, /reason|blank/i, () => advance(f, h1, ["--kind", "verify", "--reason", "  "]));
      rejects(f, /repo|attach/i, () => advance(f, h1, ["--kind", "verify", "--repo", "wrong"]));
      rejects(f, /branch|attach/i, () => advance(f, h1, ["--kind", "verify", "--branch", "wrong"]));
      rejects(f, /unknown-task|not found/i, () =>
        f.s.run([
          f.s.forge,
          "ledger",
          "advance",
          "unknown-task",
          "--from",
          h1,
          "--kind",
          "verify",
          "--reason",
          reason,
        ]),
      );
      expect(accepted(f, h1)).toHaveLength(1);
      f.eligible(f.authorize());
    });
  },
  timeout,
);

test(
  "A02 a closed task cannot acquire a new advancement",
  () => {
    withCandidate((f, h1) => {
      accepted(f, h1);
      f.deliver(f.authorize());
      rejects(f, /open|closed/i, () => advance(f, h1, ["--kind", "verify"]));
    });
  },
  timeout,
);

test(
  "A02 multi-mount selection is explicit and advance help is read-only",
  () => {
    withReviewDelivery(
      (f) => {
        const sibling = join(f.s.work, "sibling");
        f.s.git(f.s.work, "clone", "app", sibling);
        const config = parse(f.s.read(configPath));
        config.repos.push("sibling");
        f.s.privateFile(configPath, stringify(config));
        f.ledger(
          "attach",
          f.task,
          "--repo",
          "sibling",
          "--branch",
          "main",
          "--worktree",
          sibling,
          "--base",
          f.base,
          "--head",
          f.head(),
        );
        f.freeze();
        const h1 = f.change("first candidate");
        f.verify();
        const h2 = f.change("second candidate");
        f.native(f.base, h2);
        rejects(f, /ambiguous|select|multiple/i, () => advance(f, h1, ["--kind", "verify"]));
        const before = snapshot(f.s.work);
        const help = f.s.run([f.s.forge, "ledger", "advance", "--help"]);
        expect(help.code, help.err).toBe(0);
        for (const flag of [
          "--repo",
          "--branch",
          "--from",
          "--to",
          "--kind",
          "--reason",
          "--check-seq",
          "--json",
        ]) {
          expect(help.out).toContain(flag);
        }
        expect(snapshot(f.s.work)).toEqual(before);
        expect(accepted(f, h1, ["--kind", "verify", "--repo", "app", "--branch", "main"])).toHaveLength(1);
      },
      { skipFreeze: true, controlledVerification: true },
    );
  },
  timeout,
);

test(
  "A03 rejects unfrozen and drifted specs and requires a new receipt after refreezing",
  () => {
    withCandidate(
      (f, h1) => {
        rejects(f, freezeGap, () => advance(f, h1, ["--kind", "verify"]));
      },
      { freeze: false, review: false, verify: false },
    );
    withCandidate((f, h1, h2) => {
      const [old] = accepted(f, h1);
      const scope = join(f.s.work, f.scope);
      appendFileSync(scope, "\n## Additional criterion\n\nUpdated fixture constraint.\n");
      rejects(f, freezeGap, () => advance(f, h1, ["--kind", "verify"]));
      expect(invalid(f, old, freezeGap).missing.join("\n")).toMatch(verifyGap);
      f.ledger("amend", f.task, "--scope", "requirement", "--reason", "Change fixture constraint");
      f.freeze();
      f.native(f.base, h2);
      rejects(f, sourceGap, () => advance(f, h1, ["--kind", "verify"]));
      expect(invalid(f, old, freezeGap).missing.join("\n")).toMatch(verifyGap);
      f.verify();
      const h3 = f.change("third candidate");
      f.native(h2, h3);
      const [next] = accepted(f, h2);
      expect(next.freeze_seq).not.toBe(old.freeze_seq);
      expect(next.root_receipt_seq).not.toBe(old.root_receipt_seq);
      expect(readiness(f).ready).toBe(true);
    });
  },
  timeout,
);

test(
  "A04 requires a strict ancestor and rejects a target outside the attached branch",
  () => {
    withCandidate((f, h1, h2) => {
      f.git("switch", "-c", "outside", f.base);
      const outside = f.change("side branch");
      f.git("switch", "main");
      for (const [from, to] of [
        [h2, h2],
        [outside, h2],
        [h2, h1],
        ["1".repeat(40), h2],
        [h1, "2".repeat(40)],
        [h1, outside],
      ]) {
        rejects(f, ancestryGap, () => advance(f, from, ["--kind", "verify", "--to", to]));
      }
      const [row] = accepted(f, h1);
      const objects = join(f.s.work, "app", ".git", "objects");
      const object = join(objects, h1.slice(0, 2), h1.slice(2));
      const bytes = readFileSync(object);
      rmSync(object);
      expect(invalid(f, row, ancestryGap).missing.join("\n")).toMatch(verifyGap);
      writeFileSync(object, bytes);
      f.verify();
      expect(readiness(f).ready).toBe(true);
    });
  },
  timeout,
);

test(
  "A05 re-evaluates required roles against the complete span",
  () => {
    withCandidate(
      (f, h1, h2) => {
        rejects(f, reviewGap, () => advance(f, h1, ["--kind", "verify"]));
        f.native(h1, h2);
        rejects(f, reviewGap, () => advance(f, h1, ["--kind", "verify"]));
        f.native(f.base, h2);
        const config = parse(f.s.read(configPath));
        config.extensions.review = { required_roles: { targeted: ["quality", "comments"] } };
        f.s.privateFile(configPath, stringify(config));
        rejects(f, /comments|review/i, () => advance(f, h1, ["--kind", "verify"]));
        f.native(h1, h2, { role: "comments" });
        rejects(f, /comments|review/i, () => advance(f, h1, ["--kind", "verify"]));
        f.native(f.base, h2, { role: "comments" });
        const [row] = accepted(f, h1);
        const block = f.native(h1, h2, { status: "blocked", summary: "Unreviewed edge case" });
        expect(invalid(f, row, reviewGap).missing.join("\n")).toMatch(verifyGap);
        rejects(f, reviewGap, () => advance(f, h1, ["--kind", "verify"]));
        f.native(f.base, h2, { summary: `Reviewed the correction and resolved #${block.seq}` });
        expect(readiness(f).evidence_advancements).toContainEqual(
          expect.objectContaining({ seq: row.seq, valid: true }),
        );
      },
      { review: false },
    );
  },
  timeout,
);

test(
  "A06 rejects previous policy and reordered stages, restoring the exact current policy restores eligibility",
  () => {
    withCandidate((f, h1) => {
      const original = f.s.read(configPath);
      const [row] = accepted(f, h1);
      const config = parse(original);
      config.extensions.actions.check.argv.push("new-policy-value");
      f.s.privateFile(configPath, stringify(config));
      rejects(f, policyGap, () => advance(f, h1, ["--kind", "verify"]));
      expect(invalid(f, row, policyGap).missing.join("\n")).toMatch(verifyGap);
      f.s.privateFile(configPath, original);
      verificationConfig(f, { stages: ["check", "smoke"] });
      rejects(f, policyGap, () => advance(f, h1, ["--kind", "verify"]));
      invalid(f, row, policyGap);
      f.s.privateFile(configPath, original);
      expect(readiness(f).ready).toBe(true);
    });
  },
  timeout,
);

test(
  "A05 an approved blocked review waiver cannot supply a missing independent pass",
  () => {
    withCandidate(
      (f, h1, h2) => {
        rejects(f, reviewGap, () => advance(f, h1, ["--kind", "verify"]));
        const blocked = f.native(h1, h2, {
          status: "blocked",
          risk: "L3",
          summary: "A fixture risk needs review",
        });
        const waiver = f.ledger(
          "waiver",
          "create",
          "--task",
          f.task,
          "--repo",
          "app",
          "--review",
          String(blocked.seq),
          "--reason",
          "Accept fixture review risk for the delivery gate",
          "--revisit",
          "Review before the next fixture change",
        );
        f.s.hook("UserPromptSubmit", {
          session_id: f.s.env.FORGE_SESSION_ID,
          prompt: `批准 ${waiver.waiver_id}`,
        });
        expect(f.ledger("waiver", "list", "--task", f.task)).toContainEqual(
          expect.objectContaining({
            waiver_id: waiver.waiver_id,
            status: "APPROVED",
          }),
        );
        rejects(f, reviewGap, () => advance(f, h1, ["--kind", "verify"]));
        f.native(h1, h2, { summary: `Independently checked and resolved #${blocked.seq}` });
        expect(accepted(f, h1)).toHaveLength(1);
      },
      {
        review: false,
        beforeVerify: (f, h1) => {
          const config = parse(f.s.read(configPath));
          config.extensions.review = { required_roles: { targeted: ["quality"] } };
          f.s.privateFile(configPath, stringify(config));
          f.native(f.base, h1);
        },
      },
    );
  },
  timeout,
);

test(
  "A07 refuses and invalidates advancement when the target has an explicit failed verification",
  () => {
    withCandidate((f, h1, h2) => {
      verifyFail(f);
      rejects(f, /fail/i, () => advance(f, h1, ["--kind", "verify"]));
      f.verify();
      expect(readiness(f).ready).toBe(true);
      const [row] = accepted(f, h1);
      verifyFail(f);
      expect(invalid(f, row, /fail/i).missing.join("\n")).toMatch(verifyGap);
      f.verify();
      expect(readiness(f)).toMatchObject({ ready: true, missing: [] });
      expect(readiness(f).evidence_advancements).toContainEqual(
        expect.objectContaining({ seq: row.seq, sha: h2 }),
      );
      expect(receipts(f, "verify", h2).map((entry) => entry.receipt.status)).toEqual([
        "fail",
        "pass",
        "fail",
        "pass",
      ]);
    });
  },
  timeout,
);

/** Alter one event in a disposable ledger to simulate unavailable or corrupt historical data. */
function editHistory(
  f: Fixture,
  seq: number,
  change: (payload: Record<string, unknown>) => Record<string, unknown> | null,
) {
  const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"));
  try {
    const event = db
      .query<{ payload_json: string }, [string, number]>(
        "SELECT payload_json FROM events WHERE task_id = ? AND seq = ?",
      )
      .get(f.task, seq);
    expect(event).not.toBeNull();
    const payload = change(JSON.parse(event!.payload_json));
    if (payload === null) {
      db.run("DELETE FROM events WHERE task_id = ? AND seq = ?", [f.task, seq]);
      return;
    }
    const trigger = db
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_schema WHERE name='trg_events_no_update'")
      .get();
    db.transaction(() => {
      db.run("DROP TRIGGER trg_events_no_update");
      db.run("UPDATE events SET payload_json = ? WHERE task_id = ? AND seq = ?", [
        JSON.stringify(payload),
        f.task,
        seq,
      ]);
      db.run(trigger!.sql);
    })();
  } finally {
    db.close();
  }
}

test(
  "A06 rejects manual verify labels, fail and missing receipt binding, then accepts real follow-up",
  () => {
    withCandidate(
      (f, h1) => {
        rejects(f, sourceGap, () => advance(f, h1, ["--kind", "verify"]));
      },
      { verify: false, beforeVerify: (f, h1) => record(f, "verify", "pass", h1) },
    );

    withCandidate(
      (f, h1) => {
        rejects(f, /fail|source|pass/i, () => advance(f, h1, ["--kind", "verify"]));
      },
      {
        verify: false,
        beforeVerify: (f) => {
          f.verify();
          verifyFail(f);
        },
      },
    );

    withCandidate((f, h1, h2) => {
      const [row] = accepted(f, h1);
      editHistory(f, row.root_receipt_seq, ({ meta: _meta, ...payload }) => payload);
      rejects(f, sourceGap, () => advance(f, h1, ["--kind", "verify"]));
      invalid(f, row, sourceGap);
      f.verify();
      const h3 = f.change("third candidate");
      f.native(h2, h3);
      expect(accepted(f, h2)[0].root_receipt_seq).not.toBe(row.root_receipt_seq);
    });
  },
  timeout,
);

test(
  "A06 a pre-freeze receipt and current baseline waiver cannot supply an eligible source",
  () => {
    withReviewDelivery(
      (f) => {
        verificationConfig(f, { required_evidence: ["staging"] });
        const h1 = f.change("first candidate");
        const stale = record(f, "staging", "pass", h1);
        f.freeze();
        expect(stale.seq).toBeLessThan(f.status().spec.freeze_seq);
        const waiver = f.ledger(
          "waiver",
          "create",
          "--task",
          f.task,
          "--repo",
          "app",
          "--evidence",
          "staging",
          "--sha",
          h1,
          "--reason",
          "The fixture staging environment was unavailable",
        );
        f.s.hook("UserPromptSubmit", {
          session_id: f.s.env.FORGE_SESSION_ID,
          prompt: `批准 ${waiver.waiver_id}`,
        });
        expect(readiness(f).required_evidence).toContainEqual(
          expect.objectContaining({
            kind: "staging",
            status: "waived",
            waiver_id: waiver.waiver_id,
          }),
        );
        const h2 = f.change("second candidate");
        f.native(f.base, h2);
        rejects(f, /staging|source|floor|freeze/i, () => advance(f, h1, ["--kind", "staging"]));
        const exact = record(f, "staging", "pass", h1);
        expect(accepted(f, h1, ["--kind", "staging"])[0].root_receipt_seq).toBe(exact.seq);
      },
      { skipFreeze: true, controlledVerification: true },
    );
  },
  timeout,
);

test(
  "A08 all Git change endpoints participate in redlines, with repo override and explicit clearing",
  () => {
    withReviewDelivery(
      (f) => {
        f.s.privateFile("app/generated/remove.ts", "old generator output\n");
        f.s.privateFile("app/move-before.txt", "renamed without editing content\n");
        f.git("add", "--", "generated/remove.ts", "move-before.txt");
        f.git("commit", "-m", "Create first candidate");
        const h1 = f.head();
        f.verify();
        f.git("mv", "move-before.txt", "move-after.txt");
        f.git("rm", "generated/remove.ts");
        f.s.privateFile("app/revision.txt", "modified tracked file\n");
        f.s.privateFile("app/bun.lock", "dependency fixture\n");
        f.git("add", "--", "revision.txt", "bun.lock");
        f.git("commit", "-m", "Create second candidate");
        f.native(f.base, f.head());
        const [row] = accepted(f, h1);
        expect(row.diff_files).toEqual([
          "bun.lock",
          "generated/remove.ts",
          "move-after.txt",
          "move-before.txt",
          "revision.txt",
        ]);
        for (const [glob, path] of [
          ["bun.*", "bun.lock"],
          ["revision.txt", "revision.txt"],
          ["generated/**", "generated/remove.ts"],
          ["move-before.txt", "move-before.txt"],
          ["move-after.txt", "move-after.txt"],
        ]) {
          verificationConfig(f, { non_advanceable_globs: [glob] });
          const result = rejects(f, /non.advanceable|redline|glob/i, () =>
            advance(f, h1, ["--kind", "verify"]),
          );
          expect(result.err).toContain(path);
          invalid(f, row, /non.advanceable|redline|glob/i);
        }
        verificationConfig(f, {
          non_advanceable_globs: ["bun.*"],
          repos: { app: { non_advanceable_globs: ["safe/**"] } },
        });
        expect(accepted(f, h1)).toHaveLength(1);
        verificationConfig(f, { repos: { app: { non_advanceable_globs: ["move-before.txt"] } } });
        rejects(f, /move-before.txt/i, () => advance(f, h1, ["--kind", "verify"]));
        verificationConfig(f, { repos: { app: { non_advanceable_globs: [] } } });
        expect(accepted(f, h1)).toHaveLength(1);
      },
      { controlledVerification: true },
    );
  },
  timeout,
);

test(
  "A08 diagnoses malformed redlines through instance and doctor and publishes replacement semantics",
  () => {
    withReviewDelivery((f) => {
      const contract = f.s.ok([f.s.forge, "instance", "contract", "verification"]);
      expect(contract).toMatch(/non_advanceable_globs/);
      expect(contract).toMatch(/overrid|replac|clear/i);
      for (const globs of ["app/**", ["  "], ["../outside/*"], ["unclosed["]]) {
        verificationConfig(f, { non_advanceable_globs: globs });
        refusal(f.s.run([f.s.forge, "instance", "list", "--json"]), /non_advanceable_globs/);
        const doctor = f.s.run([f.s.forge, "doctor", f.s.work, "--json"]);
        expect(doctor.code, doctor.out + doctor.err).not.toBe(0);
        expect(doctor.out + doctor.err).toMatch(/non_advanceable_globs/);
      }
      verificationConfig(f, { non_advanceable_globs: [] });
      expect(f.s.run([f.s.forge, "instance", "list", "--json"]).code).toBe(0);
    });
  },
  timeout,
);

function hops(f: Fixture, h1: string, h2: string) {
  const [first] = accepted(f, h1);
  const h3 = f.change("third candidate", "side.txt");
  f.native(h2, h3);
  const [second] = accepted(f, h2);
  return { first, second, h3 };
}

test(
  "A09 traces two hops to one receipt with independent Git counts and the write-time sequences",
  () => {
    withCandidate((f, h1, h2) => {
      const { first, second, h3 } = hops(f, h1, h2);
      const evidence = receipts(f, "verify", h1)[0];
      expect(first).toMatchObject({ carried_from_sha: h1, carried_from_seq: evidence.seq, sha: h2 });
      expect(second).toMatchObject({ carried_from_sha: h2, carried_from_seq: first.seq, sha: h3 });
      for (const row of [first, second]) {
        expect(row).toMatchObject({
          root_receipt_seq: evidence.seq,
          kind: "verify",
          repo: "app",
          branch: "main",
          task_id: f.task,
          freeze_seq: f.status().spec.freeze_seq,
          reason,
          check_seq: row.seq - 1,
          policy: { policy_sha256: evidence.receipt.meta.policy_sha256, stages: ["smoke", "check"] },
        });
        expect(row.seq).toBeGreaterThan(row.carried_from_seq);
        const numstat = f
          .git("diff", "--numstat", row.carried_from_sha, row.sha)
          .split("\n")
          .map((line) => line.split("\t"));
        expect(row.diff_files).toEqual(numstat.map(([_added, _deleted, path]) => path));
        expect(row.diff_stat).toMatchObject({
          files: numstat.length,
          added: numstat.reduce((sum, [lines]) => sum + Number(lines), 0),
          deleted: numstat.reduce((sum, [, lines]) => sum + Number(lines), 0),
        });
      }
      const view = readiness(f);
      expect(view.ready).toBe(true);
      expect(view.evidence_advancements).toHaveLength(2);
      for (const row of [first, second]) {
        expect(view.evidence_advancements).toContainEqual(
          expect.objectContaining({ seq: row.seq, valid: true }),
        );
      }
      expect(receipts(f, "verify")).toEqual([evidence]);
    });
  },
  timeout,
);

for (const corruption of [
  "missing",
  "wrong binding",
  "self reference",
  "future reference",
  "false diff",
] as const) {
  test(
    `A09 broken chain history (${corruption}) cannot satisfy readiness or seed a new hop`,
    () => {
      withCandidate((f, h1, h2) => {
        const { first, second, h3 } = hops(f, h1, h2);
        editHistory(f, first.seq, (payload) => {
          switch (corruption) {
            case "missing":
              return null;
            case "wrong binding":
              return { ...payload, carried_from_sha: f.base };
            case "self reference":
              return { ...payload, carried_from_seq: first.seq };
            case "future reference":
              return { ...payload, carried_from_seq: second.seq };
            case "false diff":
              return { ...payload, diff_files: ["not-in-git.txt"] };
          }
        });
        expect(invalid(f, second, /chain|source|receipt|advance|upstream/i).missing.join("\n")).toMatch(
          verifyGap,
        );
        const h4 = f.change("fourth candidate");
        f.native(h3, h4);
        rejects(f, /chain|source|receipt|advance|upstream/i, () => advance(f, h3, ["--kind", "verify"]));
      });
    },
    timeout,
  );
}

test(
  "A09 a later real failure on an upstream hop invalidates its descendants",
  () => {
    withCandidate((f, h1, h2) => {
      const { first, second, h3 } = hops(f, h1, h2);
      f.git("switch", "--detach", h2);
      f.git("branch", "-f", "main", h2);
      f.git("switch", "main");
      try {
        verifyFail(f);
      } finally {
        f.git("merge", "--ff-only", h3);
      }
      expect(f.head()).toBe(h3);
      invalid(f, first, /fail/i);
      expect(
        invalid(f, second, new RegExp(`fail|upstream|source|chain|#${first.seq}\\b`, "i")).missing.join("\n"),
      ).toMatch(verifyGap);
    });
  },
  timeout,
);

test(
  "A10 reports invalid and valid advancements in readiness and preserves both in actual ship witnesses",
  () => {
    withCandidate((f, h1, h2) => {
      const { first, second, h3 } = hops(f, h1, h2);
      verifyFail(f);
      invalid(f, second, /fail/i);
      f.verify();
      const current = readiness(f);
      expect(current.ready).toBe(true);
      const history = current.evidence_advancements;
      expect(history).toHaveLength(2);
      expect(history).toContainEqual(expect.objectContaining({ seq: first.seq, valid: true }));
      expect(history).toContainEqual(expect.objectContaining({ seq: second.seq, valid: false }));
      const report = f.s.ok([f.s.forge, "ledger", "readiness", f.task]);
      for (const token of [
        h1,
        h2,
        h3,
        "verify",
        reason,
        "revision.txt",
        "side.txt",
        String(first.root_receipt_seq),
      ]) {
        expect(report).toContain(token);
      }
      expect(report).toMatch(/invalid/i);
      expect(report).toMatch(/fail/i);
      const envelope = f.authorize();
      const evaluation = f.ship("evaluate", envelope);
      expect(evaluation.code, evaluation.out + evaluation.err).toBe(0);
      expect(evaluation.result.evidence_advancements).toEqual(history);
      expect(receipts(f, "verify").map(({ sha, receipt }) => [sha, receipt.status, receipt.source])).toEqual([
        [h1, "pass", "tool"],
        [h3, "fail", "tool"],
        [h3, "pass", "tool"],
      ]);
      f.deliver(envelope);
      const persisted = events(f);
      const redeemed = persisted.find((event) => event.event_type === "FAST_TRACK_REDEEMED");
      const closed = persisted.find((event) => event.event_type === "TASK_CLOSED");
      expect(JSON.parse(redeemed!.payload_json)).toMatchObject({ evidence_advancements: history });
      expect(JSON.parse(closed!.payload_json)).toMatchObject({
        gate_snapshot: { attachments: [expect.objectContaining({ evidence_advancements: history })] },
      });
    });
  },
  timeout,
);

for (const override of [undefined, 16]) {
  test(
    `P04 verification advancement after a global parser limit change with repo override ${override ?? "unset"}`,
    () =>
      withCandidate(
        (f, h1, h2) => {
          const original = receipts(f, "verify", h1).at(-1)!;
          expect(original.receipt).toMatchObject({ source: "tool", status: "pass" });
          verificationConfig(f, { max_parser_input_mb: 8 });
          if (override !== undefined) {
            expect(accepted(f, h1)).toMatchObject([
              {
                sha: h2,
                root_receipt_seq: original.seq,
                policy: expect.objectContaining({ policy_sha256: original.receipt.meta.policy_sha256 }),
              },
            ]);
            expect(readiness(f).missing.join("\n")).not.toMatch(verifyGap);
          } else {
            rejects(f, policyGap, () => advance(f, h1, ["--kind", "verify"]));
            expect(readiness(f).missing.join("\n")).toMatch(verifyGap);
            f.verify();
            const current = receipts(f, "verify", h2).at(-1)!;
            expect(current.receipt).toMatchObject({ source: "tool", status: "pass" });
            expect(current.receipt.meta.policy_sha256).not.toBe(original.receipt.meta.policy_sha256);
            expect(readiness(f).missing.join("\n")).not.toMatch(verifyGap);
          }
        },
        {
          beforeVerify: (f) =>
            verificationConfig(f, override ? { repos: { app: { max_parser_input_mb: override } } } : {}),
        },
      ),
    timeout,
  );
}

test(
  "S3-02 advance resolves commit abbreviations and rejects symbolic refs",
  () => {
    withCandidate((f, h1, h2) => {
      f.git("branch", "source-revision", h1);
      for (const from of ["source-revision", "HEAD", "000", "0".repeat(40)]) {
        rejects(f, /commit|sha|object/i, () => advance(f, from, ["--kind", "verify"]));
      }
      const source = f.git("rev-parse", "--short=4", h1);
      const target = f.git("rev-parse", "--short=4", h2);
      const [row] = accepted(f, source, ["--kind", "verify", "--to", target]);
      expect(row).toMatchObject({ sha: h2, carried_from_sha: h1, valid: true });
    });
  },
  timeout,
);
