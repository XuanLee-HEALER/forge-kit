import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { readyCandidate, record } from "../helpers/evidence-fixture";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { releaseTag, timeout, withRunbook } from "../helpers/runbook-fixture";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

test(
  "after revoking a deferred tag, a fresh fixed SHA approval can publish the same tag name",
  () =>
    withRunbook(candidate, (r) => {
      const pr = r.makePull(71);
      const deferred = r.book([pr], ...r.afterTag);
      r.approve(deferred.runbook_id);
      r.execute(r.mergeCommand(pr));
      expect(r.pull(pr.number).state).toBe("MERGED");
      const target = r.currentMain();
      expect(target).not.toBe(pr.head);
      r.tag(target);
      r.f.ledger("runbook", "revoke", deferred.runbook_id);
      expect(r.show(deferred.runbook_id).status).toBe("REVOKED");
      r.deny(r.tagCommand());
      expect(r.beforeRemote()).toBe("");

      pr.task.detach(pr.repo);
      pr.task.attach(r.service.repo);
      readyCandidate(r.f, pr.task, r.service.repo);
      record(r.f, pr.task, "staging", "pass", r.service.repo);
      const fixed = success(r.create("--task", pr.task.id, "--tag", `service:${releaseTag}:${target}`));
      expect(fixed.runbook_id).not.toBe(deferred.runbook_id);
      r.approve(fixed.runbook_id);
      r.tag(pr.head);
      r.deny(r.tagCommand());
      expect(r.beforeRemote()).toBe("");

      r.tag(target);
      r.offlinePlatform(() => r.execute(r.tagCommand()));
      expect(r.beforeRemote()).toBe(target);
      expect(r.show(deferred.runbook_id).status).toBe("REVOKED");
      expect(r.show(fixed.runbook_id).status).toBe("APPROVED");
    }),
  timeout,
);

test(
  "a registered preview tag is blocked while its approval lookup is unavailable",
  () =>
    withRunbook(candidate, (r) => {
      const pr = r.makePull(72);
      const name = "preview-contract";
      expect(name).not.toMatch(/^release-/);
      const book = r.book([pr], "--tag", `service:${name}:after-merge`);
      const push = r.tagCommand(name);
      r.tag(pr.head, name);
      r.deny(push);
      expect(r.beforeRemote(r.service, name)).toBe("");

      r.approve(book.runbook_id);
      r.execute(r.mergeCommand(pr));
      const target = r.currentMain();
      r.tag(target, name);
      r.unavailableLedger(() => {
        r.deny(push);
        expect(r.beforeRemote(r.service, name)).toBe("");
      });
      expect(r.show(book.runbook_id).status).toBe("APPROVED");
      r.offlinePlatform(() => r.execute(push));
      expect(r.beforeRemote(r.service, name)).toBe(target);
    }),
  timeout,
);

test(
  "ordinary runbook creation rejects a PR whose head moves during required CI lookup",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(73);
      const b = r.makePull(74);
      r.book([a, b]);
      const past = r.list();
      const next = b.repo.git("commit-tree", b.head + "^{tree}", "-p", b.head, "-m", "Advance hosted PR");
      expect(next).not.toBe(b.head);
      expect(b.repo.head()).toBe(b.head);

      const gh = join(r.s.bin, "gh");
      const original = join(r.s.bin, "fixture-gh");
      const changed = join(r.s.root, "head-changed-during-checks");
      const state = join(r.s.root, "platform", b.number + ".json");
      renameSync(gh, original);
      writeFileSync(
        gh,
        `#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const state = ${JSON.stringify(state)};
const changed = ${JSON.stringify(changed)};
if (args[0] === "pr" && args[1] === "checks" && args[2]?.split("/").at(-1) === ${JSON.stringify(String(b.number))} && !existsSync(changed)) {
  const pr = JSON.parse(readFileSync(state, "utf8"));
  writeFileSync(state, JSON.stringify({...pr, headRefOid: ${JSON.stringify(next)}}));
  writeFileSync(changed, pr.headRefOid);
}
const result = Bun.spawnSync([${JSON.stringify(original)}, ...args]);
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exit(result.exitCode ?? 1);
`,
        { mode: 0o755 },
      );

      refusal(r.create(...r.flags([a, b])), /head|change|stale|漂移|版本/i);
      expect(existsSync(changed)).toBe(true);
      expect(readFileSync(changed, "utf8")).toBe(b.head);
      expect(r.pull(b.number).headRefOid).toBe(next);
      expect(b.repo.head()).toBe(b.head);
      expect(r.list()).toEqual(past);

      r.patchPull(b.number, { headRefOid: b.head });
      const recovered = r.book([a, b]);
      expect(r.show(recovered.runbook_id).task_ids).toEqual([a.task.id, b.task.id]);
    }),
  timeout,
);
