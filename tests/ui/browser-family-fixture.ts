import { Database } from "bun:sqlite";
import { chmodSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { recordReview } from "../../src/ledger/review/review-record";
import { appendEventInTx } from "../../src/ledger/base/transactions";
import { resolveInstance } from "../../src/workbench/instance";
import { verificationPolicy } from "../../src/workflow/workflow-config";
import {
  costArchive,
  exclusiveChild,
  exclusiveParent,
  measured,
  pricing,
  shared,
} from "../audit/cost-rollup-fixture";
import { auditFixture, timestamp } from "../helpers/audit-cli";
import { withLegacyLedger } from "../helpers/legacy-ledger";
import { sandbox } from "../helpers/sandbox";
import { auditCommand } from "./audit-http-fixture";
import { archiveTask, mainSession, primaryTask } from "./browser-content";
import type { browserFixture } from "./browser-fixture";
import { gatesTask, longGate, seedBrowserGates, shortGate } from "./browser-gate-fixture";
import { writeFixtureFile } from "./http-fixture";
import { reviewSession } from "../helpers/review-session";

export const familyTitle = "Family parent " + "LongParentTitleForNarrowBreadcrumb".repeat(3);
export const familyChildren = [
  {
    id: "family-active",
    title: "Working child " + "LongChildTitleForNarrowBreadcrumb".repeat(3),
    status: "OPEN",
    label: "进行中",
  },
  { id: "family-handoff", title: "Handed off child", status: "HANDED_OFF", label: "已移交" },
  { id: "family-partial", title: "Partly disposed child", status: "CLOSED", label: "已关闭" },
  { id: "family-unmounted", title: "Unattached closed child", status: "CLOSED", label: "已关闭" },
  { id: "family-cancelled", title: "Cancelled child", status: "CANCELLED", label: "已取消" },
] as const;
export const archiveTitle = "Historical family parent";
export const archiveChild = "family-archived-child";
export const orphan = "family-orphan";
export const missingParent = "missing-family-parent";
export const failed = "family-failed-evidence";
export const renamedTitle = "Family relationship updated by milestone";
export const failureReason = "Observed fixture failed verification";

type Fixture = ReturnType<typeof browserFixture>;
type Usage = { total_tokens: number; cache_hit_rate: number };
type Row = {
  task_id: string;
  usage: Usage | null;
  estimated_cost_usd: number | null;
  audit_status: string;
};
export type FamilyCost = {
  rollup: {
    parent: Row;
    children: Row[];
    total: Omit<Row, "task_id" | "audit_status"> & {
      rework: Record<string, number | null>;
      child_count: number;
      covered_child_count: number;
    };
    warnings: string[];
  };
};

/** Seed all states, including archival gaps that direct ledger transitions cannot manufacture. */
export function seedBrowserFamily(fixture: Fixture) {
  const ledger = fixture.alpha.ledger!;
  const update = ledger.db.query("UPDATE tasks SET status=?, closed_at=? WHERE task_id=?");
  const open = (id: string, title: string, parent?: string) =>
    ledger.openTask({
      task_id: id,
      title,
      endpoint: "local",
      depth: "targeted",
      parent_task_id: parent,
      session_id: id + "-session",
    });
  ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(familyTitle, primaryTask);
  ledger.db.query("UPDATE tasks SET status='OPEN', title=? WHERE task_id=?").run(archiveTitle, archiveTask);
  // The archived parent predates session-bearing fixtures. Add the historical anchor before opening its child.
  appendEventInTx(ledger.db, {
    task_id: archiveTask,
    event_type: "TASK_REOPENED",
    actor: "user",
    session_id: "archive-family-session",
    payload: {},
  });
  open(archiveChild, "Archive filter needle", archiveTask);
  update.run("CLOSED", timestamp(90), archiveChild);
  update.run("CANCELLED", timestamp(91), archiveTask);
  open(orphan, "Orphan family task");
  ledger.db.run("PRAGMA foreign_keys=OFF");
  ledger.db.query("UPDATE tasks SET parent_task_id=? WHERE task_id=?").run(missingParent, orphan);
  ledger.db.run("PRAGMA foreign_keys=ON");
  open(failed, "Failure-only evidence task");

  for (const child of familyChildren) {
    open(child.id, child.title, primaryTask);
    ledger.db.query("UPDATE tasks SET created_at=? WHERE task_id=?").run(timestamp(-10), child.id);
    const terminal = child.status === "CLOSED" || child.status === "CANCELLED";
    update.run(child.status, terminal ? timestamp(90) : null, child.id);
  }
  const disposed = "family-partial";
  const repoNames = ["included-repo", "excluded-repo", "pending-repo-one", "pending-repo-two"];
  const close = appendEventInTx(ledger.db, {
    task_id: disposed,
    event_type: "TASK_CLOSED",
    actor: "user",
    // Preserve the historical shared-session cost anchor on the close event.
    session_id: mainSession,
    payload: { closed_repos: repoNames.map((repo) => ({ repo, branch: "work" })) },
  });
  for (const [index, event] of (["CHILD_ABSORBED", "CHILD_DISCARDED"] as const).entries())
    appendEventInTx(ledger.db, {
      task_id: primaryTask,
      event_type: event,
      actor: "user",
      payload: {
        child_id: disposed,
        close_seq: close.seq,
        close_hash: close.entry_hash,
        repos: [repoNames[index]],
      },
    });
}

/** Publish fixed archives with a shared increment and compare against the public CLI. */
export function seedFamilyCosts(fixture: Fixture) {
  const root = fixture.alpha.path;
  const env = { ...fixture.env, FORGE_CODEX_SESSIONS_DIR: fixture.sessions };
  const config = join(root, ".workbench/models.toml");
  writeFixtureFile(config, readFileSync(config, "utf8") + pricing);
  chmodSync(join(root, ".workbench/audit"), 0o700);
  const disposable = sandbox();
  try {
    const audit = auditFixture(disposable);
    costArchive(audit, primaryTask, [exclusiveParent, shared]);
    costArchive(audit, "family-partial", [shared, { ...exclusiveChild, model: "family-unpriced" }], {
      archiveStatus: "partial",
    });
    costArchive(audit, "family-cancelled", [
      { ...exclusiveChild, key: "d".repeat(64), session_id: "zero-session", usage: measured(0, 0, 0) },
    ]);
    for (const id of [primaryTask, "family-partial", "family-cancelled"]) {
      const file = join(root, ".workbench/audit", id, "summary.json");
      writeFixtureFile(file, readFileSync(audit.path(id, "summary.json")));
      chmodSync(dirname(file), 0o700);
      chmodSync(file, 0o600);
    }
  } finally {
    disposable.cleanup();
  }
  const damaged = join(root, ".workbench/audit/family-handoff/summary.json");
  writeFixtureFile(damaged, "{");
  chmodSync(dirname(damaged), 0o700);
  chmodSync(damaged, 0o600);

  const historic = fixture.workspace("historic", { missing: true });
  withLegacyLedger(fixture.bravo.path, () => {
    const db = new Database(fixture.bravo.dbPath, { readonly: true });
    try {
      writeFixtureFile(historic.dbPath, db.serialize());
    } finally {
      db.close();
    }
  });
  const historyDb = new Database(historic.dbPath, { create: false });
  try {
    historyDb.run("PRAGMA journal_mode=DELETE");
  } finally {
    historyDb.close();
  }
  fixture.registry();
  return auditCommand<FamilyCost>(root, env, ["ledger", "cost", "--task", primaryTask, "--json"]).rollup;
}

/** Generate actual gate receipts across accepted, failed and stale bindings. */
export function seedFamilyEvidence(fixture: Fixture) {
  seedBrowserGates(fixture.alpha);
  const ledger = fixture.alpha.ledger!;
  const config = resolveInstance(fixture.alpha.path);
  const mounts = ledger.getTaskRepos(gatesTask);
  const freeze_seq = ledger.getSpecState(gatesTask).freeze_seq!;
  const receipt = (mount: (typeof mounts)[number], sha: string, freeze_seq: number) => {
    ledger.recordEvidence({
      task_id: gatesTask,
      repo: mount.repo,
      branch: mount.branch,
      sha,
      kind: "verify",
      status: "pass",
      source: "tool",
      actor: "tool",
      summary: "Passed fixture verification",
      meta: {
        mode: "all",
        review_task_id: gatesTask,
        freeze_seq,
        environment: "isolated",
        policy_sha256: verificationPolicy(
          fixture.alpha.path,
          mount.repo,
          sha,
          config,
          "isolated",
          mount.worktree!,
        ),
        stages: [{ stage: "check", exit_code: 0 }],
      },
    });
    ledger.recordEvidence({
      task_id: gatesTask,
      repo: mount.repo,
      branch: mount.branch,
      sha,
      kind: "fat",
      status: "pass",
      source: "manual",
      summary: "Passed fixture FAT",
      meta: { freeze_seq },
    });
  };
  const currentMount = mounts.find((mount) => mount.repo === longGate.repo)!;
  receipt(currentMount, currentMount.head_sha!, freeze_seq);
  ledger.amendSpec({ task_id: gatesTask, scope: "requirement", reason: "Fixture review round changed" });
  const newFreeze = ledger.freezeSpec({ task_id: gatesTask, locked_test_globs: [] }).spec.freeze_seq!;
  const earlierMount = mounts.find((mount) => mount.repo === shortGate.repo)!;
  receipt(earlierMount, earlierMount.base_sha!, newFreeze);
  const { repo, base_sha, head_sha } = currentMount;
  const failureBranch = "family-evidence-failure";
  const archiveBranch = "family-evidence-archive";
  ledger.db.query("UPDATE tasks SET status='OPEN' WHERE task_id=?").run(archiveTask);
  const git = sandbox();
  try {
    for (const [task_id, branch] of [
      [failed, failureBranch],
      [archiveTask, archiveBranch],
    ]) {
      const worktree = join(fixture.alpha.path, branch);
      git.git(currentMount.worktree!, "worktree", "add", "-b", branch, worktree, head_sha!);
      ledger.attachRepo({ task_id, repo, branch, base_sha, head_sha, worktree });
    }
  } finally {
    git.cleanup();
  }
  ledger.recordEvidence({
    task_id: archiveTask,
    repo,
    branch: archiveBranch,
    sha: head_sha,
    kind: "fat",
    status: "pass",
    source: "manual",
    summary: "Archive FAT accepted",
  });
  ledger.db.query("UPDATE tasks SET status='CANCELLED' WHERE task_id=?").run(archiveTask);
  writeFixtureFile(
    join(fixture.alpha.path, ".workbench/specs", failed, "scope.md"),
    "Failure fixture.\n\n## Assumptions & Missing Inputs\n- NONE\n",
  );
  ledger.freezeSpec({ task_id: failed, locked_test_globs: [] });
  const failureReport = join(fixture.alpha.path, ".workbench/runs", failed, "quality.md");
  writeFixtureFile(failureReport, failureReason + "\n");
  recordReview(ledger, failed, {
    repo,
    branch: failureBranch,
    base: base_sha!,
    head: head_sha!,
    role: "quality",
    status: "blocked",
    risk: "L1",
    summary: failureReason,
    report: failureReport,
    "session-id": reviewSession("family-failure-review"),
  });
}
