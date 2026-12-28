import { expect, test } from "bun:test";
import { join } from "node:path";
import { checkSpecAndTestLocks } from "../../src/guard/spec-lock";
import { Ledger } from "../../src/ledger/store";
import { loadWorkbenchConfig } from "../../src/workbench/config";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "../ledger/absorb-fixture";
import { shellInput } from "./lock-load-fixture";

test("G2 a closed child's new attachment acquires its parent's test lock only after absorption", async () => {
  await withAbsorbFixture((f) => {
    const s = f.s;
    f.task(parentSession, parent);
    const stable = f.repo("stable");
    f.attach("parent", stable, stable.base, stable.startParent());
    f.freeze(parentSession, parent);
    const fresh = f.repo("new-service");
    f.task(childSession, child, "--parent", parent);
    fresh.startChild();
    const head = fresh.childCommit("child.txt", "fixture revision");
    f.attach("child", fresh, fresh.base, head);
    f.freeze(childSession, child);
    f.review("child", fresh, fresh.base, head);
    f.verify("child", fresh);
    f.closeChild();

    const path = join(fresh.childDir, "check.ts");
    const cfg = loadWorkbenchConfig(s.work);
    const check = () =>
      checkSpecAndTestLocks(s.work, shellInput(s, "printf changed > " + JSON.stringify(path)), cfg);
    expect(check()).toBeNull();
    expect(f.absorb().results).toMatchObject([{ repo: fresh.name, is_new: true }]);
    expect(f.status().spec.locked_test_files[fresh.name + "/check.ts"]).toBeDefined();
    expect(check()).toContain(parent);
    const ledger = new Ledger(s.work);
    try {
      ledger.amendSpec({ task_id: parent, scope: "test_spec", reason: "fixture" });
      expect(check()).toBeNull();
      ledger.freezeSpec({ task_id: parent });
      expect(check()).toContain(parent);
    } finally {
      ledger.closeDb();
    }
  });
}, 50_000);
