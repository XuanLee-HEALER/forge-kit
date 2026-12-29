import { expect, test } from "bun:test";
import { existsSync, readFileSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { withLegacyLedger } from "../helpers/legacy-ledger";
import { reviewSession } from "../helpers/review-session";
import { kit, sandbox } from "../helpers/sandbox";
import { refusal, withLifecycle } from "../helpers/lifecycle-fixture";
import { listWaivers } from "../helpers/evidence-fixture";
import { upgradedStatus } from "./parent-field-expectations";

test("R3/R4 sync preserves a native unclassified block while excluding lookalike non-review history", () => {
  const releases = sandbox();
  try {
    const previous = historicalKit(releases, "0.7.6");
    const candidate = releaseCLI(releases);
    symlinkSync(join(kit, "node_modules"), join(releases.root, "node_modules"));
    withLifecycle(join(previous, "bin/forge"), (f) => {
      const t = f.open(f.initRepo("service"), "old-review");
      const format = (risk?: string) => [
        "review-record",
        t.id,
        "--repo",
        t.repo.name,
        "--branch",
        t.repo.branch,
        "--base",
        t.repo.base,
        "--head",
        t.repo.head(),
        "--role",
        "quality",
        "--status",
        "blocked",
        "--summary",
        "Found a rollout issue",
        "--report",
        f.s.privateFile(".workbench/runs/old-review/blocked.md", "Historical findings\r\n"),
        "--session-id",
        risk ? reviewSession("current-reviewer") : "historical-reviewer",
        ...(risk ? ["--risk", risk] : []),
      ];
      const old = f.ledger(...format());
      const original = f.ledger("reviews", t.id);
      expect(original).toMatchObject([
        {
          seq: old.seq,
          source: "subagent",
          role: "quality",
          status: "blocked",
          repo: t.repo.name,
          branch: t.repo.branch,
          base: t.repo.base,
          head: t.repo.head(),
          session_id: "historical-reviewer",
          report_sha256: digest(original[0].report_path),
          model: expect.any(String),
          effort: expect.any(String),
        },
      ]);
      expect(original[0].risk ?? undefined).toBeUndefined();
      const oldEvent = t.evidence().find((event) => event.seq === old.seq)!;
      expect(oldEvent.receipt.meta.risk).toBeUndefined();
      const oldReport = readFileSync(original[0].report_path);

      function lookalike(status: "blocked" | "pass") {
        // Use the historical writer to seed a valid event chain containing a non-review receipt.
        // The metadata intentionally resembles a native receipt in every other respect.
        const meta = {
          ...oldEvent.receipt.meta,
          report_status: status,
          ...(status === "blocked" ? { risk: "L3" } : {}),
        };
        return Number(
          f.s
            .ok([
              "bun",
              "-e",
              `
            import { Ledger } from ${JSON.stringify(join(previous, "historical-src/ledger/store.ts"))};
            const ledger = new Ledger(${JSON.stringify(f.s.work)});
            const event = ledger.recordEvidence(${JSON.stringify({
              task_id: t.id,
              repo: t.repo.name,
              branch: t.repo.branch,
              sha: t.repo.head(),
              kind: "note",
              status: status === "blocked" ? "fail" : "pass",
              source: "subagent",
              actor: "subagent",
              summary: "Review-shaped note",
              meta,
            })});
            ledger.closeDb();
            console.log(event.seq);
          `,
            ])
            .trim(),
        );
      }

      const spoofedBlock = lookalike("blocked");
      expect(spoofedBlock).toBeGreaterThan(old.seq);
      expect(t.evidence().at(-1)).toMatchObject({
        seq: spoofedBlock,
        receipt: {
          kind: "note",
          source: "subagent",
          status: "fail",
          meta: { ...oldEvent.receipt.meta, risk: "L3" },
        },
      });
      const before = upgradedStatus(t.status());
      f.s.ok([candidate, "sync", f.s.work]);
      const after = f.ledger("reviews", t.id);
      expect(after).toHaveLength(1);
      expect(after[0]).toMatchObject(original[0]);
      expect(after[0].risk ?? undefined).toBeUndefined();
      expect(t.status()).toEqual(before);
      expect(readFileSync(after[0].report_path)).toEqual(oldReport);

      const current = f.ledger(...format("L3"));
      expect(current.circuit_breaker).toMatchObject({
        triggered: true,
        consecutive_blocked: 2,
        latest_risk: "L3",
      });
      const spoofedPass = withLegacyLedger(f.s.work, () => lookalike("pass"));
      expect(spoofedPass).toBeGreaterThan(current.seq);
      expect(t.evidence().at(-1)).toMatchObject({
        seq: spoofedPass,
        receipt: {
          kind: "note",
          source: "subagent",
          status: "pass",
          meta: { ...oldEvent.receipt.meta, report_status: "pass" },
        },
      });
      const next = f.ledger(...format("L3"));
      expect(next.circuit_breaker).toMatchObject({
        triggered: true,
        consecutive_blocked: 3,
        latest_risk: "L3",
      });
      expect(f.ledger("reviews", t.id).map((row: { seq: number }) => row.seq)).toEqual([
        old.seq,
        current.seq,
        next.seq,
      ]);

      const waiver = (seq: number) => [
        "waiver",
        "create",
        "--task",
        t.id,
        "--repo",
        t.repo.name,
        "--review",
        String(seq),
        "--reason",
        "Accept with close monitoring",
        "--revisit",
        "Review before launch",
      ];
      const waiverBefore = t.status();
      refusal(f.call("ledger", ...waiver(old.seq)), /L3|risk|风险/i);
      expect(t.status()).toEqual(waiverBefore);
      expect(listWaivers(f, t)).toEqual([]);
      expect(f.ledger(...waiver(current.seq))).toMatchObject({
        status: "PENDING",
        review_seq: current.seq,
        head: t.repo.head(),
      });
    });
  } finally {
    releases.cleanup();
    expect(existsSync(releases.root)).toBe(false);
  }
}, 60_000);
