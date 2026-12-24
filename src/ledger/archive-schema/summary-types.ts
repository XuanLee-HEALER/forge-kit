import type { Evidence } from "../archive-facts/summary-evidence";
import type { auditedAdvancements, auditedSources } from "./summary-projections";
import type { Role, Stage, TokenField, Usage } from "../cost-facts/usage";
import type { TaskStatus } from "../base/types";
import type { BoundReviewWaiver } from "../review-facts/risk-waivers-read";

export type Rework = Evidence["rework"];

/** Version-one persisted archive summary and its optional evidence projections. */
export interface Summary {
  schema_version: number;
  task_id: string;
  status: TaskStatus;
  endpoint: string;
  created_at: string;
  closed_at: string | null;
  captured_at: string;
  wall_clock_ms: number | null;
  active_ms: number | null;
  archive_status: "no_rollout" | "partial" | "complete";
  warnings: string[];
  shared_session: boolean;
  overlapping_tasks: string[];
  usage_entries: {
    key: string | null;
    session_id: string;
    ts: string | null;
    role: Role;
    stage: Stage;
    model: string;
    usage: Usage;
  }[];
  review_waivers?: BoundReviewWaiver[];
  baseline_waivers?: NonNullable<Evidence["baselineWaivers"]>;
  evidence_advancements?: ReturnType<typeof auditedAdvancements>;
  evidence_sources?: ReturnType<typeof auditedSources>;
  sessions: {
    session_id: string;
    parent_session_id: string | null;
    turns: number | null;
    encrypted_count: number;
    role: string | null;
    model: string | null;
    effort: string | null;
    started_at: string | null;
    ended_at: string | null;
    tool_calls: number;
    usage: Usage;
    usage_by_model?: Record<string, Usage>;
  }[];
  usage: Usage;
  usage_missing: TokenField[];
  billing_usage_incomplete: boolean;
  by_role: Record<Role, Usage>;
  by_stage: Record<Stage, Usage>;
  by_model: Record<string, Usage>;
  rework: Rework;
}
