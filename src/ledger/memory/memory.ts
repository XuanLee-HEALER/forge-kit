import type { Database } from "bun:sqlite";
import { summarizeChildren } from "../child-facts/children";
import { getActiveDecisions } from "../spec/decision-queries";
import { memoryRepos } from "./memory-evidence";
import { memorySpec } from "./memory-spec";
import { memoryText, trimUtf8 } from "./memory-text";
import { fitRelayRow, latestRelay, relayBindings, relayRows } from "../relay/relay-projection";
import { readTaskReviewWaivers } from "../review-facts/risk-waivers-read";
import { getSpecState } from "../spec/spec-state";
import type { LedgerReader } from "../base/types";

const markdownLimit = 4096;

function openBlockers(db: Database, task: string) {
  return db
    .query<{ blocker_id: string; summary: string; seq: number | null }, [string]>(
      `SELECT b.blocker_id, b.summary, MAX(e.seq) AS seq
     FROM task_blockers b LEFT JOIN events e
       ON e.task_id=b.task_id AND e.event_type='BLOCKER_OPENED'
       AND CASE WHEN json_valid(e.payload_json) THEN json_extract(e.payload_json,'$.blocker_id') END=b.blocker_id
     WHERE b.task_id=? AND b.status='OPEN'
     GROUP BY b.blocker_id, b.summary
     ORDER BY seq, b.blocker_id`,
    )
    .all(task)
    .map((blocker) => ({
      seq: blocker.seq,
      blocker_id: memoryText(blocker.blocker_id, 160),
      summary: memoryText(blocker.summary),
    }));
}

/** Project the task and its direct relationships within the caller's current ledger snapshot. */
function readMemory(ledger: LedgerReader, id: string) {
  const task = ledger.getTask(id);
  if (!task) throw new Error("Task not found: " + (memoryText(id, 160) ?? ""));
  const parent = task.parent_task_id ? ledger.getTask(task.parent_task_id) : null;
  const children = summarizeChildren(ledger, id).map(({ task, summary, pendingClose }) => ({
    task_id: memoryText(task.task_id, 160) ?? "",
    title: memoryText(task.title) ?? "",
    status: task.status,
    absorbed: summary.absorbed.map((repo) => memoryText(repo, 256) ?? ""),
    discarded: summary.discarded.map((repo) => memoryText(repo, 256) ?? ""),
    pending: summary.pending.map((repo) => memoryText(repo, 256) ?? ""),
    pending_without_repos: pendingClose,
  }));
  const spec = getSpecState(ledger, id, { metadataOnly: true });
  const bindings = relayBindings(ledger, id);
  const relay = task.status === "OPEN" ? latestRelay(ledger, id, spec.freeze_seq, bindings) : undefined;
  return {
    task: {
      task_id: memoryText(id, 160) ?? "",
      title: memoryText(task.title) ?? "",
      status: task.status,
      endpoint: memoryText(task.endpoint, 96),
      verification_depth: task.verification_depth,
    },
    ...(relay ? { relay } : {}),
    parent_task_id: memoryText(task.parent_task_id, 160),
    parent_title: memoryText(parent?.title),
    children,
    pending_absorb: children.filter(
      (child) => child.status === "CLOSED" && (child.pending.length || child.pending_without_repos),
    ),
    spec: memorySpec(ledger.workbenchRoot, spec),
    decisions: getActiveDecisions(ledger.db, id)
      .filter(({ event_type }) => event_type !== "DECISION_RECORDED")
      .map(({ seq, key, summary }) => ({ seq, key: memoryText(key, 160), summary: memoryText(summary) })),
    blockers: openBlockers(ledger.db, id),
    review_waivers: readTaskReviewWaivers(ledger, id),
    repos: memoryRepos(ledger, task, spec, bindings),
    memory_path: ".workbench/runs/" + (memoryText(id, 160) ?? "") + "/memory.md",
  };
}

type MemoryProjection = ReturnType<typeof readMemory>;
export type TaskMemory = MemoryProjection & { markdown: string };
type Evidence = MemoryProjection["repos"][number]["verification" | "fat" | "deployment"];

/** Read one committed snapshot for the complete projection and render its bounded human view. */
export function taskMemory(ledger: LedgerReader, taskId: string): TaskMemory {
  const projection = ledger.db.transaction(() => readMemory(ledger, taskId))();
  return { ...projection, markdown: renderMemory(projection) };
}

function showReceipt(
  evidence: Pick<Evidence, "status" | "sha" | "freshness" | "reason">,
  includeReason = false,
) {
  if (evidence.freshness === "missing") return "missing";
  return [
    evidence.status ?? "unknown",
    evidence.freshness + (evidence.sha ? "@" + evidence.sha.slice(0, 8) : ""),
    includeReason ? evidence.reason : null,
  ]
    .filter(Boolean)
    .join(" ");
}

type MemorySection = { heading: string; rows: string[]; minimum?: string[] };

/** Build summary sections in priority order. Receipt details follow the per-repo conclusions. */
function memorySections(memory: MemoryProjection): MemorySection[] {
  const { relay, blockers, pending_absorb, repos, children, decisions, spec, review_waivers } = memory;
  return [
    {
      heading: "Specification",
      minimum: [
        [
          spec.state,
          spec.freeze_seq !== null ? "freeze #" + spec.freeze_seq : null,
          spec.reason,
          spec.ssot_confirmed ? "SSOT confirmed #" + spec.ssot_confirmed_seq : null,
        ]
          .filter(Boolean)
          .join(" · "),
        ...spec.invariants.slice(0, 1).map((row) => shorten(row, 80)),
      ],
      rows: [
        [spec.state, spec.freeze_seq !== null ? "freeze #" + spec.freeze_seq : null, spec.reason, spec.title]
          .filter(Boolean)
          .join(" · "),
        ...(spec.ssot_confirmed
          ? [`SSOT confirmed #${spec.ssot_confirmed_seq} · ${spec.ssot_confirmed_sha256}`]
          : []),
        ...(spec.addendum ? ["Addendum " + spec.addendum] : []),
        ...spec.invariants,
      ],
    },
    {
      heading: "Repositories",
      minimum: repos.slice(0, 1).map((repo) => {
        const reviews = repo.reviews
          .map((review) => `${review.role} ${review.status ?? "unknown"} ${review.freshness}`)
          .join(", ");
        return `${shorten(repo.repo + ":" + repo.branch, 48)} | Live HEAD ${repo.live_head_sha?.slice(0, 8) ?? "unavailable"} | Review ${shorten(reviews || "missing", 60)} | Verify ${showReceipt(repo.verification)}`;
      }),
      rows: repos.map((repo) => {
        const range = `${repo.base_sha?.slice(0, 8) ?? "?"}..${repo.head_sha?.slice(0, 8) ?? "?"}`;
        const reviews =
          repo.reviews.map((review) => `${review.role} ${showReceipt(review)}`).join(", ") || "missing";
        const { verification } = repo;
        const depth = verification.depth ? verification.depth + " " : "";
        const live = ` | Live HEAD ${repo.live_head_sha ?? "unavailable"}`;
        const conclusion = ` | Verify ${depth}${showReceipt(verification, true)} | FAT ${showReceipt(repo.fat, true)} | Deployment ${showReceipt(repo.deployment, true)}`;
        const identity = `${repo.repo}:${repo.branch}`;
        const row = `${identity} · ${range}${live} | Review ${reviews}${conclusion}`;
        if (Buffer.byteLength(row) <= 600) return row;
        const reviewBudget =
          600 - Buffer.byteLength(`${shorten(identity, 96)} · ${range}${live} | Review ${conclusion}`);
        return `${shorten(identity, 96)} · ${range}${live} | Review ${shorten(reviews, Math.max(12, reviewBudget))}${conclusion}`;
      }),
    },
    {
      heading: "Blockers",
      rows: blockers.map(({ blocker_id, summary }) => `${blocker_id ?? "?"} · ${summary ?? ""}`),
    },
    {
      heading: "Decisions",
      rows: [...decisions]
        .sort((a, b) => b.seq - a.seq)
        .map(({ key, summary }) => `${key ?? "?"} · ${summary ?? ""}`),
    },
    ...(relay ? [{ heading: "Session Relay", rows: relayRows(relay, memoryText) }] : []),
    {
      heading: "Pending absorption",
      rows: pending_absorb.map(
        (child) =>
          `${child.task_id} · ${child.title} · ${child.pending_without_repos ? "task-level (no repositories)" : child.pending.join(", ")}`,
      ),
    },
    {
      heading: "Accepted review dispositions",
      rows: review_waivers.map(
        (waiver) =>
          `${waiver.waiver_id} · ${waiver.disposition} · ${waiver.risk} · #${waiver.review_seq} · ${waiver.role} · ${waiver.repo}:${waiver.branch} · ${waiver.reason} · revisit: ${waiver.revisit} · approved #${waiver.approval_seq}`,
      ),
    },
    {
      heading: "Children",
      rows: children.map(
        (child) =>
          `${child.task_id} · ${child.status} · ${child.title} | absorbed ${child.absorbed.join(", ") || "none"} | discarded ${child.discarded.join(", ") || "none"} | pending ${child.pending_without_repos ? "task-level" : child.pending.join(", ") || "none"}`,
      ),
    },
    {
      heading: "Evidence details",
      rows: repos.flatMap((repo) => {
        const details = [
          ...repo.reviews.map((review) =>
            [review.role, review.summary, review.reason].filter(Boolean).join(" "),
          ),
          ...[repo.verification, repo.fat, repo.deployment].flatMap((fact) =>
            fact.summary ? [fact.kind + " " + fact.summary] : [],
          ),
          ...repo.verification.stages.map((stage) => `${stage.stage} ${stage.status}`),
          ...(repo.verification.skipped_stages ?? []).map(({ id, reason }) => `${id} skipped (${reason})`),
          ...Object.entries(repo.inherited).flatMap(([kind, proof]) =>
            proof ? [`inherited ${kind} @${proof.sha?.slice(0, 8) ?? "?"} ${proof.reason}`] : [],
          ),
        ];
        return details.length ? [repo.repo + " · " + repo.branch + " | " + details.join(" · ")] : [];
      }),
    },
  ];
}

function shorten(row: string, budget: number): string {
  if (Buffer.byteLength(row) <= budget) return row;
  return budget >= 3 ? trimUtf8(row, budget - 3) + "…" : trimUtf8(row, budget);
}

function sectionText(heading: string, rows: string[]): string {
  return rows.length ? "\n\n## " + heading + rows.map((row) => "\n- " + row).join("") : "";
}

/** Render from sanitized facts, reserving space for each core section before expanding any of them. */
export function renderMemory(memory: MemoryProjection, budget = markdownLimit): string {
  const { task, parent_task_id, parent_title, repos } = memory;
  const limit = Math.min(budget, markdownLimit);
  const suffix = `\n\nEntries omitted or shortened. Run forge ledger list --json or forge ledger memory ${task.task_id} --json.\n`;
  const guidance = repos.length ? "\n\nRun forge ledger readiness for the delivery decision." : "";
  const sections = memorySections(memory).filter(({ rows }) => rows.length);
  const core = sections.filter(
    ({ heading }) =>
      ["Specification", "Repositories", "Blockers", "Decisions"].includes(heading) ||
      (heading === "Session Relay" && memory.relay?.stale),
  );
  const taskHeading = `# Task ${task.task_id} · ${task.status}`;
  const details =
    `\n\n${task.title} · ${task.endpoint ?? "?"}/${task.verification_depth}` +
    (parent_task_id ? `\nParent ${parent_task_id} · ${parent_title ?? ""}` : "");
  const minimum = core.map(
    (section) =>
      section.minimum ?? [shorten(section.rows[0], section.heading === "Session Relay" ? 100 : 96)],
  );
  const size = (heading: string, rows: string[]) => Buffer.byteLength(sectionText(heading, rows));
  const minimumSize = minimum.reduce((bytes, rows, i) => bytes + size(core[i].heading, rows), 0);
  const full = core.map((section) => section.rows.map((row) => shorten(row, 600)));
  const fullSize = full.reduce((bytes, rows, i) => bytes + size(core[i].heading, rows), 0);
  const baseBudget = limit - Buffer.byteLength(suffix + guidance);
  if (baseBudget < 0) return shorten(taskHeading + suffix, limit);
  const heading = shorten(
    taskHeading + details,
    Math.min(baseBudget, Math.max(Buffer.byteLength(taskHeading), baseBudget - minimumSize)),
  );
  let remaining = baseBudget - Buffer.byteLength(heading);
  let omitted = heading !== taskHeading + details;
  const selected = new Map<MemorySection, string[]>();
  let expandOlderDecisions = () => {};

  // Reduced budgets still share space between sections instead of dropping later core facts.
  if (fullSize <= remaining) {
    for (const [i, section] of core.entries()) selected.set(section, full[i]);
    remaining -= fullSize;
  } else if (minimumSize > remaining) {
    for (const [i, section] of core.entries()) {
      const budget = Math.floor(remaining / (core.length - i));
      const prefixBytes = size(section.heading, [""]);
      const summary = shorten(minimum[i].join(" · "), budget - prefixBytes);
      if (!summary) continue;
      selected.set(section, [summary]);
      remaining -= size(section.heading, [summary]);
    }
    omitted = true;
  } else {
    for (const [i, section] of core.entries()) selected.set(section, minimum[i]);
    remaining -= minimumSize;

    // Expand each core section's leading facts before using spare space on additional rows.
    const counts = new Map<MemorySection, number>();
    for (const section of core) {
      const leading =
        section.heading === "Specification"
          ? 1 +
            Number(memory.spec.ssot_confirmed) +
            Number(!!memory.spec.addendum) +
            Number(memory.spec.invariants.length > 0)
          : 1;
      const rows = section.rows.slice(0, leading).map((row, index) => {
        if (section.heading === "Repositories" && Buffer.byteLength(row) > 600)
          return section.minimum?.[index] ?? shorten(row, 600);
        return shorten(row, 600);
      });
      const delta = size(section.heading, rows) - size(section.heading, selected.get(section)!);
      if (delta <= remaining) {
        remaining -= delta;
        selected.set(section, rows);
        counts.set(section, leading);
      }
    }
    // Prefer several complete recent decisions when the invariant list or receipt list is large.
    const expand = (section: MemorySection) => {
      const count = counts.get(section);
      if (count === undefined || count >= section.rows.length) return false;
      const row = shorten(section.rows[count], 600);
      const bytes = Buffer.byteLength("\n- " + row);
      if (bytes > remaining) return false;
      selected.get(section)!.push(row);
      remaining -= bytes;
      counts.set(section, count + 1);
      return true;
    };
    const decisions = core.find(({ heading }) => heading === "Decisions");
    if (decisions) for (let i = 0; i < 3 && expand(decisions); i++) {}
    let progress = true;
    while (progress) {
      progress = false;
      for (const section of core) if (section !== decisions && expand(section)) progress = true;
    }
    expandOlderDecisions = () => {
      if (decisions) while (expand(decisions)) {}
    };
  }

  for (const section of sections) {
    if (core.includes(section)) continue;
    if (section.heading === "Evidence details") expandOlderDecisions();
    const rows: string[] = [];
    for (const row of section.rows) {
      const overhead =
        Buffer.byteLength("\n- ") + (rows.length ? 0 : Buffer.byteLength("\n\n## " + section.heading));
      const rowBudget = Math.min(600, remaining - overhead);
      if (rowBudget < 12) break;
      const fitted =
        section.heading === "Session Relay" ? fitRelayRow(row, rowBudget) : shorten(row, rowBudget);
      const bytes = overhead + Buffer.byteLength(fitted);
      if (bytes > remaining) break;
      rows.push(fitted);
      remaining -= bytes;
    }
    selected.set(section, rows);
  }
  expandOlderDecisions();
  const body = sections
    .map((section) => {
      const rows = selected.get(section) ?? [];
      if (rows.length !== section.rows.length || rows.some((row, i) => row !== section.rows[i]))
        omitted = true;
      return sectionText(section.heading, rows);
    })
    .join("");
  return heading + body + guidance + (omitted ? suffix : "\n");
}
