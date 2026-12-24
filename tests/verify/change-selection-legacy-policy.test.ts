import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { changeSelectionFixture } from "./change-selection-fixture";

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

test("C07 the frozen baseline's unconditional receipt satisfies readiness and still requires re-execution", () => {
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
    const probe = join(f.s.root, "legacy-verification-probe");
    f.open([r]);
    f.review(r);
    expect(f.readiness(r.name)).toMatchObject({ ready: false });

    // Rebind the event to this fixture's candidate while preserving the captured receipt payload.
    f.appendReceipt(r, legacy);
    expect(f.evidence()).toEqual([legacy]);
    expect(f.readiness(r.name)).toMatchObject({
      ready: true,
      missing: [],
      evidence_sources: [{ kind: "verify", receipt_seq: legacy.seq, source: "direct" }],
    });
    expect(f.evidence()).toEqual([legacy]);
    expect(existsSync(probe)).toBe(false);

    expect(f.checkPass(f.verify(r, "--mode", "all")).reused).not.toBe(true);
    expect(readFileSync(probe, "utf8")).toBe("ran");
    const history = f.evidence();
    expect(history).toHaveLength(2);
    expect(history[0]).toEqual(legacy);
    expect(history[1]?.meta).toMatchObject({
      policy_sha256: legacy.meta.policy_sha256,
      base_sha: r.base,
      selected_stages: ["legacyProbe"],
      skipped_stages: [],
    });
  } finally {
    f.s.cleanup();
  }
}, 25_000);
