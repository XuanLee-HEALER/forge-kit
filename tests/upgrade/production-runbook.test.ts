import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { releaseTag, timeout, withRunbook } from "../helpers/runbook-fixture";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

test(
  "R1 a released v0.7.3 ordinary runbook can continue after instance sync",
  () => {
    const old = join(historicalKit(release, "0.7.3"), "bin/forge");
    withRunbook(old, (r) => {
      const a = r.makePull(31);
      const book = r.book([a], "--tag", `service:${releaseTag}:${a.head}`);
      expect(book.task_id).toBe(a.task.id);
      r.approve(book.runbook_id);

      r.s.ok([candidate, "sync", r.s.work]);
      expect(r.show(book.runbook_id)).toMatchObject({ task_id: a.task.id, status: "APPROVED" });
      r.tag(a.head);
      r.execute(r.tagCommand());
      expect(r.beforeRemote()).toBe(a.head);
    });
  },
  timeout,
);
