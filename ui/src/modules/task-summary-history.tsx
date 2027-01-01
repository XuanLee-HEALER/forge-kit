import { InteractionDetails } from "../interaction-state";
import { BindingLine, DataBlock, State, timestamp } from "../components";
import type { PhaseProjection, TaskDetail } from "../contracts";

/** Match evidence records by their exact repository and branch binding. */
export const bindingKey = (repo: string, branch: string) => JSON.stringify([repo, branch]);

/** Render only the ledger's resolved phase history and checkpoint validity. */
export function PhaseHistory({ phase }: { phase: PhaseProjection }) {
  return (
    <InteractionDetails stateKey="detail.phaseHistory" open className="gate-binding">
      <summary>
        Phase · 阶段 {phase.current.phase_id} · {phase.current.status}
      </summary>
      <ul className="plain-list">
        {phase.history.map((record) => (
          <li key={record.phase_id}>
            <strong>
              {record.phase_id} · {record.title}
            </strong>{" "}
            <code>{record.status}</code>
            {record.scope && <p>{record.scope}</p>}
            {record.exit_criteria.length > 0 && (
              <ul>
                {record.exit_criteria.map((criterion, index) => (
                  <li key={index}>{criterion}</li>
                ))}
              </ul>
            )}
            {record.summary && <p>{record.summary}</p>}
            {record.next && <p>{record.next}</p>}
          </li>
        ))}
      </ul>
      {phase.targets.map((target) => (
        <div key={bindingKey(target.repo, target.branch)} className="gate-binding">
          <BindingLine repo={target.repo} branch={target.branch} sha={target.effective_base_sha} />
          <p>
            有效评审起点 <code>{target.effective_base_sha}</code>
          </p>
          {target.chain.map((checkpoint) => (
            <p key={checkpoint.seq}>
              {checkpoint.phase_id} · <code>{checkpoint.checkpoint_sha}</code> ·{" "}
              {checkpoint.valid ? "有效签收" : "签收已失效"} {checkpoint.reason}
            </p>
          ))}
        </div>
      ))}
      {phase.pivots.map((pivot) => (
        <p key={pivot.seq}>
          {pivot.from_phase_id} → {pivot.to_phase_id} · {pivot.reason} · 作废决策{" "}
          {pivot.superseded_decision_seqs.length}
          {pivot.invalidate_checkpoints && " · 作废签收链"}
        </p>
      ))}
    </InteractionDetails>
  );
}

const advancementWitness = {
  current: "当前检查",
  close: "关账见证",
  ship: "交付见证",
  unchecked: "未校验",
};

export function AdvancementHistory({ detail }: { detail: TaskDetail }) {
  const records = detail.evidence_advancements ?? [];
  if (!records.length) return detail.closure ? <p className="muted">档案中无证据递进记录。</p> : null;
  return (
    <InteractionDetails stateKey="detail.advancements" open>
      <summary>证据递进</summary>
      {records.map((record) => (
        <InteractionDetails
          key={record.seq}
          stateKey={`detail.advancement.${record.seq}`}
          className="gate-binding"
        >
          <summary>
            <strong>
              #{record.seq} {record.kind ?? "未知类型"}
            </strong>{" "}
            <span>
              {advancementWitness[record.witness]} ·{" "}
              {record.valid === null
                ? "有效性未知"
                : !record.valid
                  ? "已失效"
                  : record.accepted
                    ? "有效，已采信"
                    : "有效，未采信"}
            </span>
          </summary>
          <p>
            <code>{record.carried_from_sha ?? "未知来源"}</code> → <code>{record.sha ?? "未知目标"}</code>
          </p>
          {record.invalid_reason && <p>{record.invalid_reason}</p>}
          <DataBlock value={record} />
        </InteractionDetails>
      ))}
    </InteractionDetails>
  );
}

export function ApprovalHistory({ approvals }: { approvals: TaskDetail["approvals"] }) {
  return (
    <InteractionDetails stateKey="detail.approvals">
      <summary>审批</summary>
      {approvals.length === 0 ? (
        <p className="muted">没有待处理的审批。</p>
      ) : (
        <ul className="plain-list">
          {approvals.map((item, index) => (
            <li key={index}>
              <strong>{item.title}</strong> <code>{item.id}</code> <State state={item.status} />
              <time>{timestamp(item.ts)}</time>
            </li>
          ))}
        </ul>
      )}
    </InteractionDetails>
  );
}
