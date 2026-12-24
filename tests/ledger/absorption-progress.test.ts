import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "./absorb-fixture";
import { verifyHistoricalChild } from "./absorb-receipt-fixture";

const timeout = 45_000;

test(
  "T12 a clean merge with a missing role suggests review from the recorded parent head",
  () =>
    withAbsorbFixture((f) => {
      const app = f.repo("app");
      f.task(parentSession, parent);
      const p0 = app.startParent();
      expect(p0).not.toBe(app.base);
      f.attach("parent", app, app.base, p0);
      f.freeze(parentSession, parent);
      f.review("parent", app, app.base, p0);
      f.review("parent", app, app.base, p0, "comments");

      f.task(childSession, child, "--parent", parent);
      app.startChild(p0);
      const c1 = app.childCommit("api.ts", "export const feature = true;");
      f.attach("child", app, p0, c1);
      f.freeze(childSession, child);
      f.review("child", app, p0, c1);
      verifyHistoricalChild(f, app);
      f.closeChild();

      f.config.extensions.review.role_triggers.push({ role: "comments", globs: ["api.ts"] });
      f.configure();
      app.merge("--no-ff");
      const merge = app.head();
      expect(app.git("show", "-s", "--format=%P", merge)).toBe(`${p0} ${c1}`);
      expect(app.tree(merge)).toBe(app.tree(c1));
      expect(app.git("diff", "--name-only", p0, merge)).toBe("api.ts");

      const [receipt] = f.absorb().results;
      expect(receipt).toMatchObject({
        old_head: p0,
        new_head: merge,
        child_head: c1,
        verification: { inherited: true },
      });
      expect(receipt.next_steps).toEqual([
        expect.stringContaining(`--role comments --base ${p0} --head ${merge}`),
      ]);
      expect(f.readiness(app.name)).toMatchObject({
        ready: false,
        missing: [expect.stringContaining("comments")],
      });

      f.review("parent", app, p0, merge, "comments");
      expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    }),
  timeout,
);

test(
  "T10 and T14 an advanced new branch keeps the closed mount and its locked tests",
  () =>
    withAbsorbFixture((f) => {
      const service = f.repo("new-service");
      const stable = f.repo("stable");
      const lockPath = `${service.name}/check.ts`;
      f.task(parentSession, parent);
      f.attach("parent", stable, stable.base, stable.startParent());
      f.freeze(parentSession, parent);
      const parentSpec = f.status().spec;
      expect(parentSpec.locked_test_files).not.toHaveProperty(lockPath);

      f.task(childSession, child, "--parent", parent);
      service.startChild();
      const c1 = service.childCommit("service.txt", "closed service version");
      f.attach("child", service, service.base, c1);
      f.freeze(childSession, child);
      f.review("child", service, service.base, c1);
      f.verify("child", service);
      const witness = f.event("EVIDENCE_CAPTURED", child);
      expect(witness.sha).toBe(c1);
      expect(JSON.parse(witness.payload_json)).toMatchObject({ kind: "verify", status: "pass" });
      const close = f.closeChild();
      const closedLock = f.status(child).spec.locked_test_files[lockPath];
      expect(closedLock).toBeTruthy();

      const c2 = service.childCommit("README.md", "updated service notes");
      expect(service.short("diff", "--name-only", c1, c2)).toBe("README.md");
      const gitBefore = service.gitState();
      const receipt = f.absorb();
      expect(receipt).toMatchObject({ close_seq: close.seq, close_hash: close.entry_hash });
      expect(receipt.results).toMatchObject([
        {
          is_new: true,
          child_head: c1,
          new_head: c1,
          verification: { inherited: true, source: { seq: witness.seq, entry_hash: witness.entry_hash } },
        },
      ]);
      expect(service.gitState()).toEqual(gitBefore);
      expect(f.attachment(service.name)).toMatchObject({
        branch: service.branch("child"),
        base_sha: service.base,
        head_sha: c1,
      });
      expect(JSON.parse(f.event("CHILD_ABSORBED").payload_json).new_mount_locks).toMatchObject({
        files: { [lockPath]: closedLock },
        revisions: { [service.name]: expect.arrayContaining([c1]) },
      });
      expect(f.status().spec).toMatchObject({
        locked_test_files: { ...parentSpec.locked_test_files, [lockPath]: closedLock },
        freeze_seq: parentSpec.freeze_seq,
        drifted_locked_tests: [],
      });

      const pending = f.readiness(service.name);
      expect(pending).toMatchObject({ ready: false, bindings: [{ head: c2 }] });
      expect(pending.missing.join("\n")).toContain(`Verification for ${service.name}@${c2}`);
      expect(pending.missing.join("\n")).not.toContain(lockPath);

      const checkFile = join(service.childDir, "check.ts");
      const original = readFileSync(checkFile);
      writeFileSync(checkFile, 'console.log("changed locked check");\n');
      expect(f.status().spec.drifted_locked_tests).toEqual([lockPath]);
      expect(f.readiness(service.name).missing.join("\n")).toContain(`冻结测试文件发生漂移 (${lockPath})`);
      writeFileSync(checkFile, original);
      expect(f.readiness(service.name)).toEqual(pending);
    }),
  timeout,
);

test(
  "E08 formal evidence tracks each task and preserves the parent progress before absorption",
  () =>
    withAbsorbFixture((f) => {
      const app = f.repo("app");
      f.task(parentSession, parent);
      const p0 = app.startParent();
      f.attach("parent", app, app.base, p0);
      f.freeze(parentSession, parent);
      f.review("parent", app, app.base, p0);

      f.task(childSession, child, "--parent", parent);
      app.startChild(p0);
      f.attach("child", app, p0, p0);
      f.freeze(childSession, child);
      const c1 = app.childCommit("api.ts", "export const childChange = true;");
      f.review("child", app, p0, c1);
      expect(f.attachment(app.name, child).head_sha).toBe(c1);
      expect(f.attachment(app.name, parent).head_sha).toBe(p0);
      verifyHistoricalChild(f, app);
      f.closeChild();

      const independent = app.parentCommit("local.ts", "export const parentChange = true;");
      f.verify("parent", app);
      expect(f.attachment(app.name, parent).head_sha).toBe(independent);
      app.merge("--no-ff");
      const merged = app.head();
      f.verify("parent", app);
      expect(f.attachment(app.name, parent).head_sha).toBe(merged);
      expect(f.attachment(app.name, child).head_sha).toBe(c1);
      const pending = f.ledger(parentSession, "memory", parent, "--json");
      expect(pending.children).toContainEqual(
        expect.objectContaining({ task_id: child, pending: [app.name] }),
      );
      expect(f.readiness(app.name).ready).toBe(false);

      const [receipt] = f.absorb().results;
      expect(receipt).toMatchObject({
        old_head: independent,
        new_head: merged,
        child_head: c1,
        review: [{ role: "quality", intervals: [{ base: p0, head: c1 }] }],
      });
      expect(f.ledger(parentSession, "memory", parent, "--json").children).toContainEqual(
        expect.objectContaining({ task_id: child, pending: [] }),
      );
      const remaining = f.readiness(app.name);
      expect(remaining.ready).toBe(false);
      expect(remaining.missing.join("\n")).toContain(independent.slice(0, 8));
      f.review("parent", app, p0, merged);
      expect(f.readiness(app.name)).toMatchObject({ ready: true, missing: [] });
    }),
  timeout,
);
