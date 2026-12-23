import { expect, test } from "bun:test";
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { initWorkbench } from "../../src/cli/cli";
import { humanFastTrack } from "../../src/ledger/delivery/fast-track";
import { Ledger } from "../../src/ledger/store";
import { cmd, feature, git, remote, root, useReleaseFixture, verifyFeature } from "../helpers/release";

useReleaseFixture();

test("B4 waiting for PR checks and subsequent failure preserve the current advancement witness", () => {
  initWorkbench({ targetDir: root, kitRoot: join(import.meta.dir, "../..") });
  const f = feature("api", 1);
  verifyFeature(f);
  writeFileSync(join(f.wt, "src/review-note.md"), "Review notes for the acceptance fixture.\n");
  git(f.wt, "add", "src/review-note.md");
  git(f.wt, "commit", "-m", "Add review notes");
  const head = git(f.wt, "rev-parse", "HEAD");
  remote(1, { headRefOid: head, baseRefOid: f.base, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" });
  // Reuse the fixture's native review registration for the second candidate.
  // The exact result remains available alongside the advancement witness.
  verifyFeature({ ...f, head });
  const [proof] = cmd(
    "advance",
    f.task,
    "--from",
    f.head,
    "--kind",
    "verify",
    "--reason",
    "Only review notes were added",
    "--json",
  );
  const state = join(root, "ci-state");
  writeFileSync(
    join(root, "bin/gh"),
    `#!/usr/bin/env bun
const [group, command, selector, api] = process.argv.slice(2);
if (group === "pr" && command === "view") console.log(await Bun.file(${JSON.stringify(join(root, "pr-1"))}).text());
else if (group === "pr" && command === "checks")
  console.log(JSON.stringify([{ name: "CI", bucket: await Bun.file(${JSON.stringify(state)}).text() }]));
else if (group === "api" && api.endsWith("/git/ref/heads/main")) console.log(${JSON.stringify(f.base)});
else process.exit(1);
`,
    { mode: 0o755 },
  );
  writeFileSync(state, "pass");
  const book = cmd(
    "runbook",
    "create",
    "--title",
    "Fixture PR",
    "--task",
    f.task,
    "--exact",
    "--pr",
    "api:1",
  );
  const { envelope_id } = cmd(
    "fast-track",
    "prepare",
    f.task,
    "--runbook",
    book.runbook_id,
    "--paths",
    "src/**",
  );
  const approvals = new Ledger(realpathSync(root));
  try {
    humanFastTrack(approvals, envelope_id, "fixture", true);
  } finally {
    approvals.closeDb();
  }

  function ship() {
    const result = Bun.spawnSync(
      [
        process.execPath,
        join(import.meta.dir, "../../src/bin/cli.ts"),
        "ship",
        "run",
        "--envelope",
        envelope_id,
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          FORGE_WORKBENCH_ROOT: root,
          FORGE_SESSION_ID: "fixture",
          CODEX_SESSION_ID: "fixture",
        },
      },
    );
    expect(result.exitCode, result.stderr.toString()).toBe(1);
    return JSON.parse(result.stdout.toString());
  }

  const witness = [
    expect.objectContaining({ seq: proof.seq, carried_from_sha: f.head, sha: head, valid: true }),
  ];
  writeFileSync(state, "pending");
  const waiting = ship();
  expect(waiting.reason.message).toMatch(/pending/i);
  expect(waiting.evidence_advancements).toEqual(witness);
  expect(waiting.receipts).toEqual([]);

  writeFileSync(state, "fail");
  const degraded = ship();
  expect(degraded).toMatchObject({ status: "DEGRADED", receipts: [], evidence_advancements: witness });
  const events = cmd("status", "--task", f.task, "--json").events;
  const saved = events.find((event: { event_type: string }) => event.event_type === "FAST_TRACK_DEGRADED");
  expect(JSON.parse(saved.payload_json).evidence_advancements).toEqual(witness);
}, 30_000);
