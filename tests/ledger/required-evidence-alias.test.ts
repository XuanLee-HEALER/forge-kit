import { withLegacyLedger } from "../helpers/legacy-ledger";
import { expect, test } from "bun:test";
import { realpathSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { success } from "../helpers/lifecycle-fixture";
import {
  binds,
  capture,
  configure,
  gaps,
  readiness,
  readyCandidate,
  timeout,
  withEvidence,
} from "../helpers/evidence-fixture";
import { sandbox } from "../helpers/sandbox";

test(
  "E04 retargeting a repository alias cannot transfer a smoke attestation to another repository",
  () => {
    const bundle = sandbox();
    try {
      withEvidence(releaseCLI(bundle), (f) => {
        configure(f, ["smoke"]);
        const a = f.initRepo("service");
        const b = f.siblingClone(a);
        const head = a.head();
        expect(b.head()).toBe(head);
        expect(b.branch).toBe(a.branch);
        const t = f.open(a, "evidence-alias-binding", "push", [b]);
        readyCandidate(f, t);
        readyCandidate(f, t, b);
        gaps(f, t, ["smoke"], "missing", a);
        gaps(f, t, ["smoke"], "missing", b);

        const legacy = join(historicalKit(f.s, "0.7.2"), "dist", "cli.js");
        const legacySmoke = (repo: typeof a) =>
          withLegacyLedger(f.s.work, () =>
            success(
              f.s.run([
                "bun",
                legacy,
                "ledger",
                "record",
                t.id,
                ...binds(repo),
                "--kind",
                "smoke",
                "--status",
                "pass",
                "--summary",
                "Legacy fixture acceptance",
              ]),
            ),
          );
        const oldPath = legacySmoke(a);
        expect(t.evidence().find((row) => row.seq === oldPath.seq)).toMatchObject({
          task_id: t.id,
          repo: a.name,
          branch: a.branch,
          sha: head,
          receipt: { kind: "smoke", status: "pass", source: "manual" },
        });
        const expectedPass = (seq: number) => ({
          repo: a.name,
          branch: a.branch,
          head,
          kind: "smoke",
          status: "pass",
          receipt_seq: seq,
          receipt_status: "pass",
        });
        expect(readiness(f, t, a)).toMatchObject({
          ready: true,
          required_evidence: [expectedPass(oldPath.seq)],
        });

        const alias = { ...a, name: "current-service" };
        const link = join(f.s.work, alias.name);
        symlinkSync(a.dir, link, "dir");
        expect(realpathSync(link)).toBe(realpathSync(a.dir));
        const pinned = success(capture(f, t.id, alias, "smoke"));
        expect(readiness(f, t, a)).toMatchObject({
          ready: true,
          required_evidence: [expectedPass(pinned.seq)],
        });
        gaps(f, t, ["smoke"], "missing", b);

        const oldAlias = legacySmoke(alias);
        expect(oldAlias.seq).toBeGreaterThan(pinned.seq);
        expect(t.evidence().find((row) => row.seq === oldAlias.seq)).toMatchObject({
          task_id: t.id,
          repo: alias.name,
          branch: a.branch,
          sha: head,
          receipt: { kind: "smoke", status: "pass", source: "manual" },
        });
        unlinkSync(link);
        symlinkSync(b.dir, link, "dir");
        expect(realpathSync(link)).toBe(realpathSync(b.dir));

        gaps(f, t, ["smoke"], "missing", b);
        expect(readiness(f, t, a)).toMatchObject({
          ready: true,
          required_evidence: [expectedPass(pinned.seq)],
        });
      });
    } finally {
      bundle.cleanup();
    }
  },
  timeout,
);
