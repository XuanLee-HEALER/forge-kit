import { expect, test } from "bun:test";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workbench/workflow-config";
import { prepareFixture, verifyPass } from "./prepare-fixture";

test("verification policy binds the original commit tree when a replacement ref exists", () => {
  const f = prepareFixture({ "rules.txt": "replacement rules" });
  try {
    f.file(f.dir, "rules.txt", "candidate rules");
    f.commit(f.dir, "change declared input in the candidate", "rules.txt");
    const { head } = f.open();

    const check = f.probe("check", "", 'readFileSync("rules.txt", "utf8")', "verify");
    check.inputs = ["rules.txt"];
    f.configure({ check }, { environment: "isolated" });
    const config = resolveInstance(f.s.work);
    const policy = (revision: string) =>
      verificationPolicy(f.s.work, "service", revision, config, "isolated", f.dir);
    const original = policy(head);
    expect(policy(f.base)).not.toBe(original);

    verifyPass(f.verify());
    expect(f.steps()).toEqual([expect.objectContaining({ id: "check", head, value: "candidate rules" })]);
    expect(f.receipts()).toEqual([
      expect.objectContaining({
        sha: head,
        status: "pass",
        meta: expect.objectContaining({ policy_sha256: original }),
      }),
    ]);
    f.git(f.dir, "replace", head, f.base);
    expect(f.git(f.dir, "show", head + ":rules.txt")).toBe("replacement rules");
    expect(f.git(f.dir, "--no-replace-objects", "show", head + ":rules.txt")).toBe("candidate rules");
    expect(policy(head)).toBe(original);
    f.expectCleaned();
  } finally {
    f.s.cleanup();
  }
}, 20_000);
