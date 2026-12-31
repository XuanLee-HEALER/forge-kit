import type { TaskStatus } from "./task-evidence";

export interface CostUsage {
  input_tokens: number | null;
  cached_input_tokens: number | null;
  uncached_input_tokens: number | null;
  cache_write_input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  total_tokens: number | null;
  cache_hit_rate: number | null;
}

export interface Rework {
  review_records?: number;
  review_rounds?: number | null;
  review_blocked: number;
  review_incomplete: number;
  verify_failures: number;
  test_failures: number;
  lint_failures: number;
  build_failures: number;
  spec_amendments: number;
}

export interface CostReport {
  usage?: CostUsage | null;
  estimated_cost: number | null;
  coverage: {
    matched_tasks: number;
    readable_summaries: number;
    missing_summaries: number;
    damaged_summaries: number;
    partial_summaries: number;
    unknown_creation_time: number;
    no_rollout_summaries: number;
  };
  by_role?: Record<string, CostUsage | null> | null;
  by_stage?: Record<string, CostUsage | null> | null;
  by_model?: Record<string, CostUsage | null> | null;
  since_at: string | null;
  warnings: string[];
}

export interface InstanceCost extends CostReport {
  days: number | "all";
  rework_top: { task_id: string; score: number; rework: Rework }[];
}

interface RollupMetrics {
  usage: CostUsage | null;
  estimated_cost_usd: number | null;
  billing_usage_incomplete: boolean;
  rework: Rework | null;
}

interface RollupTask extends RollupMetrics {
  task_id: string;
  title: string;
  status: TaskStatus;
  audit_status: "complete" | "partial" | "no_rollout" | "live" | "missing" | "damaged";
  warnings?: string[];
}

/** A parent's rows describe individual audits. Only total carries de-duplicated usage. */
export interface CostRollup {
  parent: RollupTask;
  children: Array<
    RollupTask & {
      absorption_status: {
        absorbed: string[];
        discarded: string[];
        pending: string[];
        pending_close: boolean;
      };
    }
  >;
  total: RollupMetrics &
    Pick<CostReport, "by_role" | "by_stage" | "by_model"> & {
      child_count: number;
      covered_child_count: number;
    };
  warnings: string[];
}

export interface TaskCost extends CostReport {
  rollup?: CostRollup;
  task_id: string;
  rework?: Rework;
  shared_session?: boolean;
  overlapping_tasks?: string[];
}
