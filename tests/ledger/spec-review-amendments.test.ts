import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import type { EventRecord } from "../../src/ledger/base/types";
import { withReviewDelivery } from "../helpers/review-delivery";
import { refusal, success } from "../helpers/lifecycle-fixture";

type Fixture = Parameters<Parameters<typeof withReviewDelivery>[0]>[0];
const timeout = 90_000;
const roles = ["business", "comments", "quality", "simplify"] as const;
const reason = "Approved fixture contract revision";
const addendumA = "# Addendum\n\n- A: Preserve the original revision label in diagnostics.\n";
const addendumB = "- B: Include the diagnostic source in the output.\n";
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const put = (f: Fixture, name: string, contents: string) =>
  f.s.privateFile(`${f.specDir}/${name}.md`, contents);
const read = (f: Fixture, name: string) => f.s.read(`${f.specDir}/${name}.md`);
const spec = (f: Fixture) => f.ledger("spec-status", f.task);
const run = (f: Fixture, ...args: string[]) => f.s.run([f.s.forge, "ledger", ...args]);
const plan = (f: Fixture, ...args: string[]) => success(run(f, "review-plan", f.task, ...args, "--json"));
const events = (f: Fixture) => f.status().events;
const ready = (f: Fixture, expected: boolean) => {
  const result = run(f, "readiness", f.task, "--json");
  expect(result.code, result.out + result.err).toBe(expected ? 0 : 1);
  const view = JSON.parse(result.out);
  expect(view.ready).toBe(expected);
  if (expected) expect(view.missing).toEqual([]);
  return view.missing.join("\n") as string;
};
const rejected = (f: Fixture, args: string[], diagnostic: RegExp) => {
  const before = events(f);
  const snapshot = spec(f);
  refusal(run(f, ...args), diagnostic);
  expect(events(f)).toEqual(before);
  expect(spec(f).freeze_seq).toBe(snapshot.freeze_seq);
  expect(spec(f).hashes).toEqual(snapshot.hashes);
};
const amend = (f: Fixture, scope: string) => f.ledger("amend", f.task, "--scope", scope, "--reason", reason);
const pass = (f: Fixture, base: string, head: string, selected = [...roles]) => {
  for (const role of selected) f.native(base, head, { role });
};

test(
  "S01 full freeze records three documents and addendum amendments are append-only",
  () => {
    withReviewDelivery(
      (f) => {
        const first = spec(f);
        const ssot = read(f, "ssot");
        expect(first.hashes).toEqual({
          ssot: hash(ssot),
          tech_spec: hash(read(f, "tech-spec")),
          test_spec: hash(read(f, "test-spec")),
        });
        put(f, "addendum", addendumA);
        rejected(f, ["freeze", f.task], /addendum|amend/i);
        rejected(f, ["amend", f.task, "--scope", "addendum"], /reason/i);
        amend(f, "addendum");
        put(f, "tech-spec", "Keep the reader and diagnostic label.\n");
        put(f, "test-spec", "Check nonempty revisions and diagnostic label.\n");
        f.freeze();
        expect(spec(f).hashes).toMatchObject({ ssot: first.hashes.ssot, addendum: hash(addendumA) });

        amend(f, "addendum");
        put(f, "addendum", addendumA + addendumB);
        f.freeze();
        expect(spec(f).hashes.addendum).toBe(hash(addendumA + addendumB));
        const head = f.change("diagnostic label");
        pass(f, f.base, head);
        f.verify();
        ready(f, true);

        put(f, "addendum", addendumA);
        expect(spec(f).drift_detected).toBe(true);
        expect(spec(f).drifted_files).toContain(`${f.specDir}/addendum.md`);
        expect(ready(f, false)).toMatch(/addendum.md/);
        rmSync(join(f.s.work, f.specDir, "addendum.md"));
        expect(spec(f).drift_detected).toBe(true);
        expect(ready(f, false)).toMatch(/addendum.md/);
        put(f, "addendum", addendumA + addendumB);
        expect(spec(f).drift_detected).toBe(false);
        ready(f, true);

        amend(f, "addendum");
        put(f, "ssot", ssot.replace("nonempty", "empty"));
        rejected(f, ["freeze", f.task], /ssot/i);
        put(f, "ssot", ssot);
        put(f, "addendum", addendumA.replace("Preserve", "Remove") + addendumB);
        rejected(f, ["freeze", f.task], /addendum|append/i);
        put(f, "addendum", "# Addendum\n\n" + addendumB);
        rejected(f, ["freeze", f.task], /addendum|append/i);
        put(f, "addendum", addendumA + addendumB + "- C: Describe the format of the source label.\n");
        f.freeze();
        expect(spec(f).hashes.ssot).toBe(first.hashes.ssot);
        const changes = events(f).filter((e: { event_type: string }) => e.event_type === "SPEC_AMENDED");
        expect(changes).toHaveLength(3);
        for (const change of changes) {
          expect(JSON.parse(change.payload_json)).toMatchObject({ scope: "addendum", reason });
          expect(change.seq).toBeGreaterThan(first.freeze_seq);
        }
        expect(changes[2].seq).toBeLessThan(spec(f).freeze_seq);
      },
      { full: true },
    );
  },
  timeout,
);

function revise(f: Fixture, scope: string) {
  amend(f, scope);
  switch (scope) {
    case "requirement":
    case "invariant":
      put(f, "ssot", read(f, "ssot").replace("nonempty", "nonempty and labeled"));
      f.s.hook("UserPromptSubmit", { session_id: f.s.env.FORGE_SESSION_ID, prompt: `确认规格 ${f.task}` });
      break;
    case "tech_spec":
      put(f, "tech-spec", read(f, "tech-spec") + "Preserve the label in the reader.\n");
      break;
    case "test_spec":
      put(f, "test-spec", read(f, "test-spec") + "Check the additional examples.\n");
      break;
    case "addendum":
      put(f, "addendum", addendumA);
      break;
  }
  f.freeze();
}

function pending(f: Fixture, base: string, head: string, selected: readonly string[], tier = "standard") {
  expect(plan(f).pending_ranges).toContainEqual(
    expect.objectContaining({ base, head, roles: [...selected], tier }),
  );
}

for (const scope of ["requirement", "invariant", "tech_spec", "addendum", "test_spec"]) {
  test(
    `S03 role-specific coverage and verification after ${scope} amendment`,
    () => {
      withReviewDelivery(
        (f) => {
          const h1 = f.change("reviewed prefix");
          pass(f, f.base, h1);
          const history = f.reviews();
          const first = spec(f);
          revise(f, scope);
          const full =
            scope === "tech_spec"
              ? ["quality", "simplify"]
              : ["requirement", "invariant"].includes(scope)
                ? [...roles]
                : [];
          const incremental = roles.filter((role) => !full.includes(role));
          const current = spec(f);
          expect(current.freeze_seq).toBeGreaterThan(first.freeze_seq);
          for (const role of roles) {
            expect(current.review_floor_seq[role]).toBe(
              full.includes(role) ? current.freeze_seq : first.review_floor_seq[role],
            );
          }
          const h2 = f.change("new revision");
          if (full.length) pending(f, f.base, h2, full);
          if (incremental.length) pending(f, h1, h2, incremental);
          pass(f, h1, h2);
          if (full.length) {
            const diagnostic = ready(f, false);
            for (const role of full) {
              expect(diagnostic).toMatch(
                new RegExp(role + "[^\\n]*" + f.base.slice(0, 7) + "[^\\n]*" + h1.slice(0, 7)),
              );
            }
            for (const role of incremental)
              expect(diagnostic).not.toMatch(new RegExp(role + "[^\\n]*" + f.base.slice(0, 7)));
            for (const role of full) f.native(f.base, h2, { role });
          }
          expect(f.reviews().slice(0, history.length)).toEqual(history);
          // A successful review prefix cannot substitute for fresh verification.
          ready(f, false);
          f.verify();
          ready(f, true);
          if (scope === "tech_spec") {
            revise(f, "test_spec");
            expect(spec(f).review_floor_seq).toEqual(current.review_floor_seq);
            f.verify();
            ready(f, true);
          }
          if (scope === "test_spec") {
            revise(f, "test_spec");
            expect(spec(f).review_floor_seq).toEqual(current.review_floor_seq);
            ready(f, false);
            f.verify();
            ready(f, true);
          }
        },
        { full: true },
      );
    },
    timeout,
  );
}

test(
  "S04 old blocked and incomplete findings survive refreeze and require explicit same-role repair",
  () => {
    withReviewDelivery(
      (f) => {
        const h1 = f.change("reviewed prefix");
        pass(f, f.base, h1, ["business", "comments"]);
        const blocked = f.native(f.base, h1, { role: "quality", status: "blocked" }).seq;
        const incomplete = f.native(f.base, h1, { role: "simplify", status: "incomplete" }).seq;
        revise(f, "test_spec");
        const h2 = f.change("repair candidate");
        pass(f, h1, h2, ["business", "quality", "simplify"]);
        const h3 = f.change("reviewed suffix");
        pass(f, h2, h3);
        f.verify();
        let diagnostic = ready(f, false);
        expect(diagnostic).toMatch(new RegExp(`quality[^\\n]*#${blocked}\\b`));
        expect(diagnostic).toMatch(new RegExp(`simplify[^\\n]*#${incomplete}\\b`));
        expect(diagnostic).toMatch(new RegExp(`comments[^\\n]*${h1.slice(0, 7)}[^\\n]*${h2.slice(0, 7)}`));
        f.native(h1, h3, { role: "simplify", summary: `Checked #${incomplete}` });
        expect(ready(f, false)).toContain("#" + incomplete);
        f.native(f.base, h3, { role: "quality", summary: `Reproduced and repaired #${blocked}` });
        f.native(f.base, h3, { role: "simplify", summary: `Completed the original report #${incomplete}` });
        diagnostic = ready(f, false);
        expect(diagnostic).not.toContain("#" + blocked);
        expect(diagnostic).not.toContain("#" + incomplete);
        f.native(h1, h3, { role: "comments" });
        ready(f, true);
      },
      { full: true },
    );
  },
  timeout,
);

test(
  "S04 a retained old report off the delivery ancestry cannot cover a rewritten prefix",
  () => {
    withReviewDelivery(
      (f) => {
        const h1 = f.change("reviewed prefix");
        pass(f, f.base, h1);
        revise(f, "test_spec");
        const h2 = f.change("new tail");
        pass(f, h1, h2);
        f.verify();
        ready(f, true);
        // Only the disposable repository is rewritten.
        f.git("reset", "--hard", f.base);
        const replacement = f.change("new independent ancestry");
        f.verify();
        expect(ready(f, false)).toMatch(/quality/);
        pass(f, f.base, replacement);
        ready(f, true);
      },
      { full: true },
    );
  },
  timeout,
);

test(
  "S04 legacy scalar floor history retains valid records without reviving expired reviews",
  () => {
    withReviewDelivery(
      (f) => {
        const h1 = f.change("historical prefix");
        const old = f.native(f.base, h1, { role: "business", status: "blocked" }).seq;
        pass(f, f.base, h1);
        revise(f, "requirement");
        const h2 = f.change("historical reviewed update");
        pass(f, f.base, h2, ["comments", "quality", "simplify"]);
        const prior = spec(f);
        // Construct a complete hash-chained legacy fixture from the real native events.
        // Legacy snapshots had the scalar evidence floor, not per-role floor snapshots.
        const history: EventRecord[] = events(f);
        const db = new Database(join(f.s.work, ".workbench/ledger/ledger.sqlite"), { create: false });
        try {
          withImmediateTx(db, () => {
            db.run("DELETE FROM events WHERE task_id = ?", [f.task]);
            for (const row of history) {
              const payload = JSON.parse(row.payload_json);
              if (row.event_type === "SPEC_FROZEN") delete payload.review_floor_seq;
              const actual = appendEventInTx(db, { ...row, payload });
              expect(actual.seq).toBe(row.seq);
            }
          });
        } finally {
          db.close();
        }
        expect(spec(f).review_floor_seq).toEqual(prior.review_floor_seq);
        expect(spec(f).evidence_floor_seq.review).toBe(prior.evidence_floor_seq.review);
        revise(f, "test_spec");
        const h3 = f.change("new amendment tail");
        pass(f, h2, h3);
        f.verify();
        expect(spec(f).review_floor_seq).toEqual(prior.review_floor_seq);
        const diagnostic = ready(f, false);
        expect(diagnostic).toMatch(/business/);
        expect(diagnostic).not.toContain("#" + old);
        for (const role of ["comments", "quality", "simplify"]) expect(diagnostic).not.toContain(role);
        expect(plan(f).pending_ranges).toEqual([
          expect.objectContaining({ base: f.base, head: h2, roles: ["business"] }),
        ]);
        f.native(f.base, h3, { role: "business" });
        ready(f, true);
      },
      { full: true },
    );
  },
  timeout,
);

test(
  "S05 mixed review plans use actual pending interval scale and explicit selections preserve other gaps",
  () => {
    withReviewDelivery(
      (f) => {
        for (let i = 0; i < 31; i++) f.s.privateFile(`app/large/${i}.txt`, "one line\n");
        f.git("add", "--", "large");
        f.git("commit", "-m", "Large reviewed prefix");
        const h1 = f.head();
        pending(f, f.base, h1, roles, "partitioned");
        pass(f, f.base, h1);
        revise(f, "test_spec");
        const h2 = f.change("small handwritten change");
        expect(plan(f).pending_ranges).toEqual([
          expect.objectContaining({
            base: h1,
            head: h2,
            roles: [...roles],
            tier: "standard",
            stats: expect.objectContaining({ handwritten_files: 1 }),
          }),
        ]);
        revise(f, "tech_spec");
        const mixed = plan(f);
        expect(mixed.pending_ranges).toHaveLength(2);
        expect(mixed.pending_ranges).toContainEqual(
          expect.objectContaining({
            base: f.base,
            head: h2,
            roles: ["quality", "simplify"],
            tier: "partitioned",
            stats: expect.objectContaining({ handwritten_files: 32 }),
          }),
        );
        expect(mixed.pending_ranges).toContainEqual(
          expect.objectContaining({
            base: h1,
            head: h2,
            roles: ["business", "comments"],
            tier: "standard",
            stats: expect.objectContaining({ handwritten_files: 1 }),
          }),
        );
        const selected = plan(f, "--base", h1, "--head", h2);
        expect(selected).toMatchObject({ base: h1, head: h2, tier: "standard" });
        expect(selected.pending_ranges).toEqual(mixed.pending_ranges);
        pass(f, h1, h2);
        f.verify();
        expect(ready(f, false)).toMatch(/quality/);
        pass(f, f.base, h2, ["quality", "simplify"]);
        expect(plan(f).pending_ranges).toEqual([]);
        ready(f, true);
      },
      { full: true },
    );
  },
  timeout,
);
