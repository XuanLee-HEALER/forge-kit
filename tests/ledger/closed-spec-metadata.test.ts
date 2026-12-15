import { expect, test } from "bun:test";
import { Ledger } from "../../src/ledger/store";
import { task } from "../../src/ui/projections/task-projections";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "./absorb-fixture";

test("closed detail preserves locks added in the frozen round and outstanding specification amendment", async () => {
  await withAbsorbFixture((f) => {
    f.task(parentSession, parent);
    const stable = f.repo("stable");
    f.attach("parent", stable, stable.base, stable.startParent());
    const frozen = f.freeze(parentSession, parent).spec;
    expect(Object.keys(frozen.locked_test_files)).toEqual(["stable/check.ts"]);

    const added = f.repo("new-service");
    f.task(childSession, child, "--parent", parent);
    added.startChild();
    const head = added.childCommit("check.ts", 'console.log("new service verification executed");');
    f.attach("child", added, added.base, head);
    const childSpec = f.freeze(childSession, child).spec;
    f.review("child", added, added.base, head);
    f.verify("child", added);
    f.closeChild();
    expect(f.absorb().freeze_seq).toBe(frozen.freeze_seq);

    const amendedReason = "Revise the verification criteria for both attached services";
    f.ledger(parentSession, "amend", parent, "--scope", "test_spec", "--reason", amendedReason);
    const expectedSpec = {
      state: "AMENDED",
      freeze_seq: frozen.freeze_seq,
      locked_test_files: {
        "stable/check.ts": frozen.locked_test_files["stable/check.ts"],
        "new-service/check.ts": childSpec.locked_test_files["new-service/check.ts"],
      },
      amend_reason: amendedReason,
      stale_stages: ["test"],
    };
    expect(f.status().spec).toMatchObject(expectedSpec);
    expect(
      f.ledger(
        parentSession,
        "close",
        parent,
        "--no-archive",
        "--force-incomplete",
        "--reason",
        "Fixture stopped pending work",
      ).task.status,
    ).toBe("CLOSED");

    const ledger = new Ledger(f.s.work, { readonly: true });
    try {
      const detail = task(ledger, parent);
      expect(detail).toMatchObject({ closure: { status: "available" }, spec: expectedSpec });
      expect(detail.spec?.locked_test_files).toEqual(expectedSpec.locked_test_files);
    } finally {
      ledger.closeDb();
    }
  });
}, 45_000);
