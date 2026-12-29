import { expect, test } from "bun:test";
import { changeSelectionFixture, type SelectionReceipt } from "./change-selection-fixture";

// Captured from the frozen 0.13.27 baseline 9070d046bd4ab509e3d02ce1ffd04a20929007db
// with precisely the configuration and changed path below. Its old conditional selection
// skipped an explicit action input outside when_globs, which was legal in that version.
const legacy = {
  kind: "verify",
  meta: {
    base_sha: "c74c42262a521ec399213d8493f127d18bdb20a0",
    changed_files_sha256: "8c4abd994b5c2f1a940ee028806f50b4a2cbc38a2fe45405200287c456919dbc",
    duration_ms: 444,
    environment: "worktree",
    freeze_seq: 3,
    mode: "all",
    offline: false,
    policy_sha256: "a55984ec6f6b1c798b6affc5f7e52059587ed095fbe11baab755f81347bf4649",
    reuse_key: "2c946570b5937c6f980b35b2ce0b471625803d4b1bfecc7ef61873acd5408a92",
    review_task_id: "change-selection",
    selected_stages: [],
    skipped_stages: [{ id: "probe", reason: "no_matching_changes" }],
    stages: [],
    started_at: "2026-12-29T22:17:55.353Z",
  },
  source: "tool",
  status: "pass",
  summary: "Configured verification stages",
  seq: 5,
  repo: "app",
} satisfies SelectionReceipt & { kind: string; source: string };

test("T09 old default conditional receipt still satisfies its historical selection but cannot attest a named plan", () => {
  const f = changeSelectionFixture();
  try {
    const config = `repos: [app]
extensions:
  actions:
    probe:
      purpose: verify
      argv: [bun, -e, "console.log('probe')"]
      inputs: [input.txt]
  stages:
    probe: { action: probe, when_globs: [src/**] }
  verification:
    stages: [probe]
`;
    f.s.privateFile(".workbench/workbench.yaml", config);
    const r = f.repo("app", { "input.txt": "original" }, (dir) => {
      f.write(dir, "input.txt", "changed");
      return f.commit(dir, "candidate", ["input.txt"]);
    });
    f.open([r]);
    f.review(r);
    // Git timestamps vary in the recreated fixture. Rebind only the base SHA;
    // the manifest hash, selection and policy are preserved from the old receipt.
    f.appendReceipt(r, { ...legacy, meta: { ...legacy.meta, base_sha: r.base } });
    expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
    f.s.privateFile(
      ".workbench/workbench.yaml",
      config + "    profiles: {acceptance: {stages: [probe]}}\n    required_profiles: [acceptance]\n",
    );
    expect(f.readiness(r.name).ready).toBe(false);
    expect(f.readiness(r.name).missing.join("\n")).toContain("acceptance");
    const result = f.checkPass(f.verify(r, "--mode", "all", "--profile", "acceptance"));
    expect(result.executed_count).toBe(1);
    expect(f.evidence().at(-1)?.meta).toMatchObject({
      selected_stages: ["probe"],
      verification_profile: "acceptance",
      stages: [{ stage: "probe", exit_code: 0 }],
    });
    expect(f.readiness(r.name)).toMatchObject({ ready: true, missing: [] });
  } finally {
    f.s.cleanup();
  }
}, 30_000);
