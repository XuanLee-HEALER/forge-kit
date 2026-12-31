import { withSpecReadScope } from "../spec/spec-read-scope";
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
import { projectPhase } from "../phase/phase-projection";
import type { PhaseProjection } from "../phase/phase-types";
import { phaseMemoryRows } from "./memory-phase";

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
  const phase = projectPhase(ledger, id);
  return {
    ...(phase && {
      phase: JSON.parse(
        JSON.stringify(phase, (_key, value) =>
          typeof value === "string" ? memoryText(value, Infinity) : value,
        ),
      ) as PhaseProjection,
    }),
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
    repos: memoryRepos(ledger, task, spec, bindings, phase),
    memory_path: ".workbench/runs/" + (memoryText(id, 160) ?? "") + "/memory.md",
  };
}

type MemoryProjection = ReturnType<typeof readMemory>;
export type TaskMemory = MemoryProjection & { markdown: string };
type Evidence = MemoryProjection["repos"][number]["verification" | "fat" | "deployment"];

/** Read one committed snapshot for the complete projection and render its bounded human view. */
export function taskMemory(ledger: LedgerReader, taskId: string): TaskMemory {
  const projection = ledger.db.transaction(() => withSpecReadScope(() => readMemory(ledger, taskId)))();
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

type MemorySection = {
  heading: string;
  rows: string[];
  minimum?: string[];
  essential?: string[];
  tight?: string | ((budget: number) => string);
};

type MemoryRepo = MemoryProjection["repos"][number];

/** Keep live version and both evidence conclusions intact even when receipt details cannot fit. */
function compactRepo(repo: MemoryRepo, essential = false): string {
  const reviews = repo.reviews.map(
    (review) => `${review.role} ${review.status ?? "unknown"} ${review.freshness}`,
  );
  const review =
    essential && reviews.length > 1
      ? [...new Set(repo.reviews.map(({ status, freshness }) => `${status ?? "unknown"} ${freshness}`))].join(
          ", ",
        )
      : reviews.join(", ");
  const verify =
    repo.verification.freshness === "missing"
      ? "missing"
      : `${repo.verification.status ?? "unknown"} ${repo.verification.freshness}`;
  return `${shorten(repo.repo + ":" + repo.branch, essential ? 24 : 48)} | Live HEAD ${repo.live_head_sha?.slice(0, 8) ?? "unavailable"} | Review ${review || "missing"} | Verify ${verify}`;
}

/** Build summary sections in priority order. Receipt details follow the per-repo conclusions. */
function memorySections(memory: MemoryProjection): MemorySection[] {
  const { relay, blockers, pending_absorb, repos, children, decisions, spec, review_waivers } = memory;
  const specStatus = [
    spec.state,
    spec.freeze_seq !== null ? "freeze #" + spec.freeze_seq : null,
    spec.reason,
    spec.ssot_confirmed ? "SSOT confirmed #" + spec.ssot_confirmed_seq : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const phaseRows = memory.phase && phaseMemoryRows(memory.phase, repos);
  return [
    ...(phaseRows
      ? [
          {
            heading: "Phase",
            essential: phaseRows.essential,
            tight: phaseRows.tight,
            rows: phaseRows.rows,
          },
        ]
      : []),
    {
      heading: "Specification",
      essential: [specStatus],
      minimum: [specStatus, ...spec.invariants.slice(0, 1).map((row) => shorten(row, 64))],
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
      essential: repos.slice(0, 1).map((repo) => compactRepo(repo, true)),
      minimum: repos.map((repo) => compactRepo(repo, true)),
      tight:
        repos[0] &&
        [
          "Review " +
            ([...new Set(repos[0].reviews.map(({ status }) => status ?? "unknown"))].join(", ") || "missing"),
          "Verify " + (repos[0].verification.status ?? "missing"),
          "Live HEAD " + (repos[0].live_head_sha?.slice(0, 8) ?? "unavailable"),
        ].join(" | "),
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
          ...repo.verification.stages.map((stage) =>
            stage.reused
              ? `${stage.stage} ${stage.status === "pass" ? "reused" : "unverifiable reuse"} (#${stage.reused_from_seq ?? "?"} @${stage.reused_from_sha?.slice(0, 8) ?? "?"})`
              : `${stage.stage} ${stage.status}${stage.attempts ? ` (${stage.attempts} attempts${stage.flaky_recovered ? ", recovered" : ""})` : ""}`,
          ),
          ...(repo.verification.blocked_stages ?? []).map(
            ({ id, reason, blocked_by }) => `${id} blocked (${reason}: ${blocked_by.join(", ")})`,
          ),
          ...(repo.verification.skipped_stages ?? []).map(({ id, reason }) => `${id} skipped (${reason})`),
          ...(repo.verification.narrowed_stages ?? []).map(
            ({ id, reason, status }) => `${id} ${status} (${reason})`,
          ),
          ...(repo.verification_profiles ?? []).flatMap((fact) => [
            `profile ${fact.verification_profile} · ${fact.verification_scope ?? "full"} · ${fact.status} ${fact.freshness}${fact.reason ? " " + fact.reason : ""} · #${fact.seq}`,
            ...fact.stages.map(
              (stage) =>
                `profile ${fact.verification_profile} · ${stage.stage} ${stage.reused ? "reused" : stage.status}`,
            ),
            ...(fact.narrowed_stages ?? []).map(
              ({ id, reason, status }) =>
                `profile ${fact.verification_profile} · ${id} ${status} (${reason})`,
            ),
          ]),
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
  const shortSuffix = `\n\nEntries omitted. Run forge ledger memory ${task.task_id} --json.\n`;
  const guidance = repos.length ? "\n\nRun forge ledger readiness for the delivery decision." : "";
  const sections = memorySections(memory).filter(({ rows }) => rows.length);
  const core = sections.filter(
    ({ heading }) =>
      ["Phase", "Specification", "Repositories", "Blockers", "Decisions"].includes(heading) ||
      (heading === "Session Relay" && memory.relay?.stale),
  );
  const taskHeading = `# Task ${task.task_id} · ${task.status}`;
  const details =
    `\n\n${task.title} · ${task.endpoint ?? "?"}/${task.verification_depth}` +
    (parent_task_id ? `\nParent ${parent_task_id} · ${parent_title ?? ""}` : "");
  const size = (section: MemorySection, rows: string[]) =>
    Buffer.byteLength(sectionText(section.heading, rows));
  const selected = new Map<MemorySection, string[]>();
  let heading = taskHeading;
  let remaining = limit - Buffer.byteLength(heading + shortSuffix);
  if (remaining <= 0) return shorten(heading + shortSuffix, limit);

  // Keep a small usable summary of every core section, independent of later expansion.
  const essential = core.map(
    (section) => section.essential ?? section.minimum ?? [shorten(section.rows[0], 48)],
  );
  const essentialSize = core.reduce((bytes, section, i) => bytes + size(section, essential[i]), 0);
  const replace = (section: MemorySection, rows: string[]) => {
    const delta = size(section, rows) - size(section, selected.get(section) ?? []);
    if (delta > remaining) return false;
    selected.set(section, rows);
    remaining -= delta;
    return true;
  };
  if (essentialSize <= remaining) {
    for (const [i, section] of core.entries()) replace(section, essential[i]);
  } else {
    for (const [i, section] of core.entries()) {
      const share =
        section.heading === "Phase"
          ? Math.max(Math.floor(remaining / (core.length - i)), remaining - (core.length - i - 1) * 72)
          : Math.floor(remaining / (core.length - i));
      const prefixBytes = size(section, [""]);
      const rowBudget = Math.max(0, share - prefixBytes);
      const summary =
        typeof section.tight === "function"
          ? section.tight(rowBudget)
          : shorten(section.tight ?? essential[i].join(" · "), rowBudget);
      if (summary) replace(section, [summary]);
    }
  }

  const append = (section: MemorySection, row: string) =>
    replace(section, [...(selected.get(section) ?? []), row]);
  const phase = core.find(({ heading }) => heading === "Phase");
  const spec = core.find(({ heading }) => heading === "Specification");
  const repositories = core.find(({ heading }) => heading === "Repositories");
  const blockers = core.find(({ heading }) => heading === "Blockers");
  const decisions = core.find(({ heading }) => heading === "Decisions");

  // Reserve the delivery decision guidance before expanding core facts or optional details.
  const guidanceBytes = Buffer.byteLength(guidance);
  const reservedGuidance = guidanceBytes <= remaining ? guidanceBytes : 0;
  remaining -= reservedGuidance;

  // Preserve compact core facts first, including the first invariant and repo conclusions.
  if (spec?.minimum) replace(spec, spec.minimum);
  if (phase?.essential && selected.get(phase)?.length === phase.essential.length) {
    for (const row of phase.rows.slice(phase.essential.length)) if (!append(phase, shorten(row, 600))) break;
  }
  // Keep the newest complete decisions ahead of additional attachments and their details.
  let decisionCount = 0;
  const expandDecisions = (count: number) => {
    if (!decisions) return;
    if (!decisionCount) {
      replace(decisions, [decisions.rows[0]]);
      decisionCount = 1;
    }
    while (decisionCount < Math.min(count, decisions.rows.length)) {
      if (!append(decisions, decisions.rows[decisionCount])) break;
      decisionCount++;
    }
  };
  expandDecisions(3);
  if (repositories?.minimum) {
    for (const [index, row] of repositories.minimum.entries()) {
      if (index === 0) replace(repositories, [row]);
      else if (!append(repositories, row)) break;
    }
  }
  if (blockers) replace(blockers, [shorten(blockers.rows[0], 96)]);

  // Keep the pending absorption handoff visible before filling the budget with older decisions.
  const pendingAbsorption = sections.find(({ heading }) => heading === "Pending absorption");
  if (pendingAbsorption) replace(pendingAbsorption, [shorten(pendingAbsorption.rows[0], 600)]);

  // Remaining complete decisions still outrank Relay content and supplementary receipt details.
  expandDecisions(Infinity);

  if (Buffer.byteLength(details) <= remaining) {
    heading += details;
    remaining -= Buffer.byteLength(details);
  }
  // Upgrade compact status rows and add further core details only after decisions fit.
  for (const section of [spec, repositories, blockers]) {
    if (!section) continue;
    const rows = section.rows.map((row) => shorten(row, 600));
    if (section === spec) {
      const leading = 1 + Number(memory.spec.ssot_confirmed) + Number(!!memory.spec.addendum);
      const withInvariant = leading + Number(memory.spec.invariants.length > 0);
      if (replace(section, rows.slice(0, withInvariant))) {
        for (const row of rows.slice(withInvariant)) if (!append(section, row)) break;
      }
    } else {
      if (section === repositories) {
        for (const [index, repo] of repos.entries()) {
          const current = [...(selected.get(section) ?? [])];
          current[index] = compactRepo(repo);
          if (!replace(section, current)) break;
        }
      }
      for (const [index, row] of rows.entries()) {
        const current = [...(selected.get(section) ?? [])];
        current[index] = row;
        if (!replace(section, current)) break;
      }
    }
  }

  for (const section of sections) {
    if (core.includes(section)) continue;
    for (const row of section.rows.slice(selected.get(section)?.length ?? 0)) {
      const rows = selected.get(section) ?? [];
      const overhead = size(section, [...rows, ""]) - size(section, rows);
      const rowBudget = Math.min(600, remaining - overhead);
      if (rowBudget < 12) break;
      const fitted =
        section.heading === "Session Relay" ? fitRelayRow(row, rowBudget) : shorten(row, rowBudget);
      if (!append(section, fitted)) break;
    }
  }
  const body = sections.map((section) => sectionText(section.heading, selected.get(section) ?? [])).join("");
  const omitted =
    heading !== taskHeading + details ||
    sections.some((section) => {
      const rows = selected.get(section) ?? [];
      return rows.length !== section.rows.length || rows.some((row, i) => row !== section.rows[i]);
    });
  const footer = omitted
    ? Buffer.byteLength(suffix) - Buffer.byteLength(shortSuffix) <= remaining
      ? suffix
      : shortSuffix
    : "\n";
  remaining += reservedGuidance + Buffer.byteLength(shortSuffix) - Buffer.byteLength(footer);
  return heading + body + (guidanceBytes <= remaining ? guidance : "") + footer;
}
