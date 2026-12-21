import { expect, test } from "bun:test";
import { appendFileSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { row, withAudit, type auditFixture } from "../helpers/audit-cli";
import { complete, context, event, input } from "../helpers/audit-request-fixture";
import { snapshot } from "../helpers/ledger-snapshot";
import { reviewSession } from "../helpers/review-session";

const warning = "Turn boundaries are incomplete";
const settled = [
  row(2, "event_msg", { type: "task_started", turn_id: "settled" }),
  context(3, "settled"),
  event(4, "settled", input(11), undefined, "settled-request"),
  complete(5, "settled", 2),
];
const pending = [
  row(6, "event_msg", { type: "task_started", turn_id: "pending" }),
  context(7, "pending"),
  event(8, "pending", input(19), undefined, "pending-request"),
];
const finish = JSON.stringify(complete(10, "pending", 6)) + "\n";

function publishedFiles(f: ReturnType<typeof auditFixture>, id: string) {
  return ["summary.json", "trace.jsonl"].map((name) => ({
    inode: statSync(f.path(id, name)).ino,
    bytes: f.read(id, name),
  }));
}

for (const loseMirror of [false, true]) {
  test(
    loseMirror
      ? "B03 cost preserves the archive when a mirror with unique usage disappears"
      : "B03 cost preserves the archive when the rollout loses its unfinished tail",
    () =>
      withAudit((f) => {
        const id = loseMirror ? "missing-mirror" : "truncated-rollout";
        const session = reviewSession(id);
        f.open(id, ["--session-id", session]);
        const file = f.put(session, [...settled, ...pending]);
        const mirror = loseMirror
          ? f.put(
              session,
              [...settled, ...pending, event(9, "pending", input(7), undefined, "mirror-only-request")],
              { archive: true },
            )
          : undefined;
        f.json("close", id);
        const usage = input(loseMirror ? 37 : 30);
        expect(f.summary(id)).toMatchObject({ archive_status: "partial", usage });
        expect(f.summary(id).warnings).toContain(warning);

        const before = publishedFiles(f, id);
        const ledger = snapshot(f.s.work);
        const original = readFileSync(file);
        const detached = join(f.s.root, "detached-rollout.jsonl");
        if (mirror) {
          renameSync(mirror, detached);
          appendFileSync(file, finish);
        } else {
          f.put(session, settled);
        }

        const cost = f.json("cost", id, "--json");
        expect(cost.usage).toMatchObject(usage);
        expect(cost.rollup.parent.audit_status).toBe("partial");
        expect(publishedFiles(f, id)).toEqual(before);
        expect(snapshot(f.s.work)).toEqual(ledger);

        if (mirror) {
          renameSync(detached, mirror);
        } else {
          writeFileSync(file, original);
          appendFileSync(file, finish);
        }
        const refreshed = f.json("cost", id, "--json");
        const summary = f.summary(id);
        expect(refreshed.usage).toMatchObject(usage);
        expect(summary.usage).toMatchObject(usage);
        expect(summary.warnings).toEqual(mirror ? ["Duplicate rollout files"] : []);
        expect(refreshed.rollup.parent.audit_status).toBe(mirror ? "partial" : "complete");
        expect(summary.archive_status).toBe(mirror ? "partial" : "complete");
        expect(snapshot(f.s.work)).toEqual(ledger);
      }),
    30_000,
  );
}
