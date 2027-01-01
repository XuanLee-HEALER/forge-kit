import { InteractionDetails } from "../interaction-state";
import { ChevronDown } from "../icons";
import { timestamp } from "../components";
import type { Closure, EvidenceHistory, EvidenceKind, EvidenceSummary, StageId } from "../contracts";

const names = { review: "评审", verify: "验证", fat: "FAT", overall: "取证进度" };
const kinds: EvidenceKind[] = ["review", "verify", "fat"];
const reasons = {
  different_head: "最新提交待复核",
  different_freeze: "本轮待复核",
  current_unverified: "当前未核验",
  partial: "部分仓库或评审角色待补",
  failed: "最近未通过",
  no_evidence: "从未取证",
};
const archivedStates = {
  archived: "历史已归档",
  passed: "关账时通过",
  failed: "关账时失败",
  incomplete: "关账时未满足",
  not_applicable: "关账时不适用",
} as const;

/** Show the same close provenance in the workspace and the archive list. */
export function ClosureNote({ closure }: { closure: Closure }) {
  return (
    <span className="evidence-history" data-closure-status={closure.status}>
      {closure.status === "available" ? (
        <span className="history-line">
          关账时点{" "}
          <time dateTime={closure.captured_at ?? undefined} title={closure.captured_at ?? undefined}>
            {timestamp(closure.captured_at)}
          </time>
        </span>
      ) : (
        <span className="history-line">
          {closure.status === "missing"
            ? "历史已归档（关账时尚未固化门禁快照）"
            : "历史已归档（关账门禁快照不可用）"}
        </span>
      )}
      {closure.force_reason ? (
        <span className="history-line">强关原因 {closure.force_reason}</span>
      ) : closure.force_incomplete ? (
        <span className="history-line">强制关账</span>
      ) : null}
    </span>
  );
}

/** Associate historical facts with gate groups while preserving the gate's own current result. */
export function gateEvidence(stage: StageId): EvidenceKind | undefined {
  if (stage === "review" || stage === "verify") return stage;
  if (stage === "ship") return "fat";
}

function statusText(history: EvidenceHistory) {
  if (history.state === "fresh") return "当前有效";
  if (history.state === "none") return history.latest_failure ? "尚未通过" : "从未取证";
  if (history.state !== "stale") return archivedStates[history.state];
  return (history.reason && reasons[history.reason]) || "当前未核验";
}

function Receipt({
  label,
  receipt,
}: {
  label: string;
  receipt: NonNullable<EvidenceHistory["latest_pass"]> & { summary?: string | null };
}) {
  return (
    <span className="history-receipt">
      <span>{label}</span>
      <time dateTime={receipt.ts} title={receipt.ts}>
        {timestamp(receipt.ts)}
      </time>
      <code>
        {receipt.repo} · {receipt.branch}
      </code>
      <code title={receipt.sha}>{receipt.sha.slice(0, 12)}</code>
      {receipt.freeze_seq != null && <code>冻结 #{receipt.freeze_seq}</code>}
      {receipt.role && <code>{receipt.role}</code>}
      {receipt.stage_diagnostics?.map((diagnostic, index) => (
        <span className="non-inherited-diagnostic" key={index}>
          <code>{diagnostic.stage}</code> · <code>{diagnostic.non_inherited_reason}</code>
          {diagnostic.non_inherited_detail && <span> {diagnostic.non_inherited_detail}</span>}
        </span>
      ))}
      {receipt.summary && <span className="history-failure">{receipt.summary}</span>}
    </span>
  );
}

/** Show the server's historical classification without inferring current validity in the browser. */
export function HistoryHint({
  kind,
  history,
  expanded = false,
}: {
  kind: keyof EvidenceSummary;
  history: EvidenceHistory;
  expanded?: boolean;
}) {
  return (
    <span className="evidence-history" data-evidence-state={history.state}>
      <span className="history-line">
        <span className="history-kind">{names[kind]}</span>
        <span className="history-state">{statusText(history)}</span>
        {history.pass_count > 0 && <span>{history.pass_count} 次通过</span>}
        {!expanded && history.latest_pass && (
          <time dateTime={history.latest_pass.ts} title={`最近通过 ${history.latest_pass.ts}`}>
            {timestamp(history.latest_pass.ts)}
          </time>
        )}
      </span>
      {expanded && history.latest_pass && <Receipt label="最近通过" receipt={history.latest_pass} />}
      {expanded && history.latest_failure && <Receipt label="最近未通过" receipt={history.latest_failure} />}
    </span>
  );
}

/** Keep counts and recency scannable and reveal full pass and failure bindings on demand. */
export function TaskEvidenceHistory({ summary, stateKey }: { summary: EvidenceSummary; stateKey: string }) {
  const hasReceipts = kinds.some((kind) => summary[kind].latest_pass || summary[kind].latest_failure);
  return (
    <div className="task-evidence-history" aria-label="历史取证">
      <div className="history-overview">
        <HistoryHint kind="overall" history={summary.overall} />
        {kinds.map((kind) => (
          <HistoryHint key={kind} kind={kind} history={summary[kind]} />
        ))}
      </div>
      {hasReceipts && (
        <InteractionDetails stateKey={stateKey} className="history-records">
          <summary>查看历史回执</summary>
          {kinds
            .filter((kind) => summary[kind].latest_pass || summary[kind].latest_failure)
            .map((kind) => (
              <HistoryHint key={kind} kind={kind} history={summary[kind]} expanded />
            ))}
        </InteractionDetails>
      )}
    </div>
  );
}

/** Keep archived rows compact while exposing each historical binding in line when opened. */
export function ArchiveEvidenceHistory({
  summary,
  stateKey,
}: {
  summary: EvidenceSummary;
  stateKey: string;
}) {
  return (
    <InteractionDetails stateKey={stateKey} className="archive-history">
      <summary>
        <HistoryHint kind="overall" history={summary.overall} />
        <ChevronDown size={13} aria-hidden="true" />
      </summary>
      {kinds.map((kind) => (
        <HistoryHint key={kind} kind={kind} history={summary[kind]} expanded />
      ))}
    </InteractionDetails>
  );
}
