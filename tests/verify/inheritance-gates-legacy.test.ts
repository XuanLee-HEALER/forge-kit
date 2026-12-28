import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { changeSelectionFixture, selectionTask } from "./change-selection-fixture";

// Captured by running `verify --mode all` at the frozen baseline 7afd16da2c12139a38d889299bc1c8800eafd4d2
// with this configuration and the same fixture setup. Keeping the old receipt lets this test run in shallow checkouts.
const legacy = JSON.parse(`{
  "kind": "verify",
  "meta": {
    "duration_ms": 411,
    "environment": "worktree",
    "freeze_seq": 3,
    "mode": "all",
    "policy_sha256": "dcfe556c761801a21b6a45ae85424cd7fbb0dca99b4d3a6908a1de0bae537f76",
    "reuse_key": "24120e7343d5c4fc3f2e2d83d60123c40a46bb16b72402fad19b71a14018ee80",
    "review_task_id": "change-selection",
    "stages": [{
      "action": "legacyProbe",
      "command": ["forge", "instance", "run", "legacyProbe"],
      "exit_code": 0,
      "kind": "verify",
      "options_sha256": "a4b0d63216353dd235b55f07167642ed1826377c2e73013eee5d209c3facc947",
      "output_sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "stage": "legacyProbe",
      "termination": ""
    }],
    "started_at": "2026-12-24T05:07:38.664Z"
  },
  "source": "tool",
  "status": "pass",
  "summary": "Configured verification stages",
  "seq": 5,
  "repo": "app"
}`);

test("T12 a genuine old unconditional receipt stays readable but cannot prove a new candidate", () => {
  const f = changeSelectionFixture();
  try {
    f.s.privateFile(
      ".workbench/workbench.yaml",
      `repos: [app]
extensions:
  actions:
    legacyProbe:
      purpose: verify
      argv: [bun, -e, "await Bun.write('../legacy-verification-probe', 'ran')"]
  stages:
    legacyProbe: { action: legacyProbe }
  verification:
    stages: [legacyProbe]
`,
    );
    const r = f.changedRepo();
    f.open([r]);
    f.review(r);
    const probe = join(f.s.root, "legacy-verification-probe");
    f.appendReceipt(r, legacy);
    const [original] = f.evidence();
    expect(original.meta).toEqual(legacy.meta);
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
    expect(existsSync(probe)).toBe(false);
    const previousHead = r.head;
    f.write(r.dir, "unrelated.txt", "next candidate");
    r.head = f.commit(r.dir, "next candidate", ["unrelated.txt"]);
    f.review(r);
    expect(r.head).not.toBe(previousHead);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });
    expect(f.checkPass(f.verify(r, "--mode", "all")).reused).not.toBe(true);
    expect(readFileSync(probe, "utf8")).toBe("ran");
    const receipts = f.evidence();
    expect(receipts).toHaveLength(2);
    expect(receipts[0]).toEqual(original);
    expect(receipts[1]).toMatchObject({ status: "pass" });
    expect(receipts[1].meta.stages[0]).not.toMatchObject({ reused: true });
    expect(f.ledger("status", "--task", selectionTask, "--json").events).toContainEqual(
      expect.objectContaining({ seq: receipts[1].seq, sha: r.head }),
    );
    expect(f.readiness(r.name)).toMatchObject({ ready: true });
  } finally {
    f.s.cleanup();
  }
}, 25_000);
