import { InteractionControlledDetails, InteractionRegion } from "../interaction-state";
import { ChevronDown, FileText } from "../icons";
import { BindingLine, DataBlock, GateStatus, Section, stageNames, State, timestamp } from "../components";
import type { Evidence, TaskDetail } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { InteractionDetails } from "../interaction-state";
import { specDrift } from "../shared/spec-drift";
import { ClosureNote, gateEvidence, HistoryHint } from "./evidence-history";
import { AdvancementHistory, ApprovalHistory, bindingKey, PhaseHistory } from "./task-summary-history";

export { ChildrenOverview } from "./task-summary-children";
export { MilestoneTimeline } from "./task-summary-timeline";

function Missing({ values }: { values: string[] }) {
  return (
    values.length > 0 && (
      <ul className="gap-list">
        {values.map((reason, index) => (
          <li key={index}>{reason}</li>
        ))}
      </ul>
    )
  );
}

/** Render gate evidence from the task observation and preserve each stage's expansion in the shell. */
export function GateMatrix({ task: detail, openDig, gateOpen, toggleGate }: ModuleProps) {
  if (!detail) return null;
  const { closure, readiness } = detail;
  if (detail.task.status === "ABANDONED" || (closure && closure.status !== "available"))
    return (
      <Section title="历史记录">
        {closure && <ClosureNote closure={closure} />}
        {detail.phase && <PhaseHistory phase={detail.phase} />}
        <div className="gate-extras">
          <InteractionDetails stateKey="detail.history.review">
            <summary>评审记录</summary>
            <ReviewGate detail={detail} />
          </InteractionDetails>
          <InteractionDetails stateKey="detail.history.verify">
            <summary>验证记录</summary>
            <EvidenceTable evidence={detail.verification} verification />
          </InteractionDetails>
          <InteractionDetails stateKey="detail.history.ship">
            <summary>交付记录</summary>
            <EvidenceTable evidence={detail.delivery} />
          </InteractionDetails>
          <AdvancementHistory detail={detail} />
          <ApprovalHistory approvals={detail.approvals} />
        </div>
      </Section>
    );
  const attachmentHistory = new Map(
    detail.attachment_evidence?.map(({ repo, branch, evidence_summary }) => [
      bindingKey(repo, branch),
      evidence_summary,
    ]),
  );
  return (
    <Section title="门禁矩阵">
      {closure && <ClosureNote closure={closure} />}
      {detail.phase && <PhaseHistory phase={detail.phase} />}
      <div className="gate-list">
        {detail.stages.map((stage) => {
          const kind = gateEvidence(stage.id);
          const taskHistory = kind && detail.evidence_summary?.[kind];
          return (
            <InteractionControlledDetails
              stateKey={`gate.summary.${stage.id}`}
              id={`gate-${stage.id}`}
              key={stage.id}
              className="gate"
              open={gateOpen?.[stage.id] ?? (stage.state === "fail" || stage.state === "insufficient")}
            >
              <summary
                onClick={(event) => {
                  if (!toggleGate) return;
                  event.preventDefault();
                  toggleGate(stage.id);
                }}
              >
                <strong>{stageNames[stage.id]}</strong>
                <GateStatus id={stage.id} state={stage.state} endpoint={closure?.endpoint} />
                <span className="mono muted">{stage.missing.length} 项缺口</span>
                <ChevronDown size={17} />
              </summary>
              <div className="gate-content">
                <Missing values={stage.missing} />
                {taskHistory && kind && (
                  <div className="gate-task-history">
                    <HistoryHint kind={kind} history={taskHistory} expanded />
                  </div>
                )}
                {stage.attachments.map((binding, index) => {
                  const history =
                    kind && attachmentHistory.get(bindingKey(binding.repo, binding.branch))?.[kind];
                  return (
                    <div className="gate-binding" key={index}>
                      <div className="gate-binding-header">
                        <BindingLine
                          repo={binding.repo}
                          branch={binding.branch}
                          sha={binding.head_sha}
                          freeze={binding.freeze_seq}
                        />
                        <GateStatus id={stage.id} state={binding.state} endpoint={closure?.endpoint} />
                      </div>
                      <Missing values={binding.missing} />
                      {history && kind && <HistoryHint kind={kind} history={history} expanded />}
                    </div>
                  );
                })}
                {stage.id === "spec" && <SpecGate detail={detail} openDig={openDig} />}
                {stage.id === "review" && <ReviewGate detail={detail} />}
                {stage.id === "verify" && <EvidenceTable evidence={detail.verification} verification />}
                {stage.id === "ship" && <EvidenceTable evidence={detail.delivery} />}
              </div>
            </InteractionControlledDetails>
          );
        })}
      </div>
      <div className="gate-extras">
        {readiness && (
          <InteractionDetails stateKey="detail.readiness">
            <summary>就绪详情</summary>
            <Missing values={readiness.missing} />
            {readiness.attachments.length === 0 && (
              <p className="muted">{closure ? "没有仓库挂载。" : "没有可核对的仓库挂载。"}</p>
            )}
            {readiness.attachments.map((binding, index) => (
              <div className="gate-binding" key={index}>
                <div className="gate-binding-header">
                  <BindingLine
                    repo={binding.repo}
                    branch={binding.branch}
                    sha={binding.head_sha}
                    freeze={binding.freeze_seq}
                  />
                  <State state={binding.state} />
                </div>
                {binding.reason && <p>{binding.reason}</p>}
                {binding.result && <Missing values={binding.result.missing} />}
                {binding.result && (
                  <InteractionDetails
                    stateKey={`detail.readiness.${bindingKey(binding.repo, binding.branch)}`}
                  >
                    <summary>{closure ? "关账就绪记录" : "完整就绪记录"}</summary>
                    <DataBlock value={binding.result} />
                  </InteractionDetails>
                )}
              </div>
            ))}
          </InteractionDetails>
        )}
        <AdvancementHistory detail={detail} />
        <ApprovalHistory approvals={detail.approvals} />
      </div>
    </Section>
  );
}

/** Show the confirmed specification and its recorded audit details. */
export function SpecGate({ detail, openDig }: { detail: TaskDetail; openDig: ModuleProps["openDig"] }) {
  const { closure, spec, assumptions, tech_stack: techStack } = detail;
  if (!spec) return null;
  const lockedTests = Object.keys(spec.locked_test_files ?? {});
  const specState = detail.stages.find(({ id }) => id === "spec")?.state;
  const drift = { detected: "已发现", clear: "未发现", not_applicable: "不适用", unchecked: "未核验" }[
    specDrift(spec.drift_detected, specState)
  ];
  return (
    <div className="spec-gate">
      <div className="spec-meta">
        <span>
          规格状态 <code>{spec.state ?? "未知"}</code>
        </span>
        <span>
          冻结轮次 <code>{spec.freeze_seq ?? "—"}</code>
        </span>
        {spec.ssot_confirmed && spec.ssot_confirmed_sha256 && (
          <span>
            SSOT 确认记录{" "}
            <code title={spec.ssot_confirmed_sha256}>
              #{spec.ssot_confirmed_seq} · {spec.ssot_confirmed_sha256.slice(0, 8)}
            </code>
          </span>
        )}
        {(!closure || spec.freeze_seq !== null) && (
          <span>
            锁定测试 <code>{lockedTests.length}</code>
          </span>
        )}
        <span>
          漂移 <code>{drift}</code>
        </span>
        <button
          className="control"
          type="button"
          onClick={() => openDig({ kind: "artifact", scope: "spec" })}
        >
          <FileText size={15} />
          查看规格文件
        </button>
      </div>
      <Missing values={[...(spec.drifted_files ?? []), ...(spec.drifted_locked_tests ?? [])]} />
      {spec.amend_reason && <p>变更原因 {spec.amend_reason}</p>}
      {spec.stale_stages?.length > 0 && (
        <p>
          待重新取证 <code>{spec.stale_stages.join(", ")}</code>
        </p>
      )}
      {lockedTests.length > 0 && (
        <InteractionDetails stateKey="detail.spec.locked-tests">
          <summary>锁定测试文件</summary>
          <Missing values={lockedTests} />
        </InteractionDetails>
      )}
      <InteractionDetails stateKey="detail.spec.assumptions">
        <summary>假设与缺失输入</summary>
        <DataBlock value={assumptions} />
      </InteractionDetails>
      <InteractionDetails stateKey="detail.spec.tech-stack">
        <summary>技术栈核对</summary>
        <DataBlock value={techStack} />
      </InteractionDetails>
    </div>
  );
}

function ReviewGate({ detail }: { detail: TaskDetail }) {
  if (detail.reviews.length === 0) return <p className="muted">没有评审记录。</p>;
  return (
    <div className="plain-list">
      {detail.reviews.map((review, index) => {
        const reportRoles =
          review.recorded === null
            ? [...new Set(review.result?.flatMap(({ role }) => (role ? [role] : [])))]
            : [];
        return (
          <div className="gate-binding" key={index}>
            <BindingLine
              repo={review.repo}
              branch={review.branch}
              sha={review.head_sha}
              freeze={review.freeze_seq}
            />
            {review.recorded !== null ? (
              <>
                <p>
                  所需角色{" "}
                  <code>{review.required == null ? "未知" : review.required.join(", ") || "无"}</code>
                </p>
                <p>
                  已记录角色 <code>{review.recorded?.join(", ") || "无"}</code>
                </p>
              </>
            ) : (
              reportRoles.length > 0 && (
                <p>
                  报告角色 <code>{reportRoles.join(", ")}</code>
                </p>
              )
            )}
            {review.review_waivers && review.review_waivers.length > 0 && (
              <>
                <p>关账采纳的评审风险豁免</p>
                <ul className="plain-list">
                  {review.review_waivers.map(({ waiver_id, review_seq, role, status }) => (
                    <li key={waiver_id}>
                      <code>{waiver_id}</code> · <code>{role}</code> · 评审 <code>#{review_seq}</code> ·{" "}
                      <code>{status}</code>
                    </li>
                  ))}
                </ul>
              </>
            )}
            {review.result != null && (
              <InteractionDetails
                stateKey={`detail.review.${JSON.stringify([review.repo, review.branch, review.head_sha, review.freeze_seq])}`}
              >
                <summary>评审结果</summary>
                <DataBlock value={review.result} />
              </InteractionDetails>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EvidenceTable({ evidence, verification = false }: { evidence: Evidence[]; verification?: boolean }) {
  if (evidence.length === 0) return <p className="muted">没有回执记录。</p>;
  return (
    <InteractionRegion
      stateKey={JSON.stringify(["gates.receipts", verification])}
      className="table-scroll"
      role="region"
      aria-label="门禁回执"
      tabIndex={0}
    >
      <table className="table data-table evidence-table">
        <caption>回执记录</caption>
        <thead>
          <tr>
            <th>仓库与版本</th>
            <th>阶段</th>
            <th>回执状态</th>
            {verification && <th>耗时</th>}
            <th>时间</th>
          </tr>
        </thead>
        <tbody>
          {evidence.map((row, index) => (
            <tr key={index}>
              <td>
                <BindingLine repo={row.repo} branch={row.branch} sha={row.head_sha} freeze={row.freeze_seq} />
              </td>
              <td>
                <code>{row.stage}</code>
                {row.verification_profile && (
                  <div className="muted">
                    计划 <code>{row.verification_profile}</code>
                  </div>
                )}
                {row.non_inherited_reason && (
                  <div className="muted non-inherited-diagnostic">
                    <code>{row.non_inherited_reason}</code>
                    {row.non_inherited_detail && <span> {row.non_inherited_detail}</span>}
                  </div>
                )}
                {row.summary && <div className="muted">{row.summary}</div>}
                {row.blocked_by && (
                  <div className="muted">
                    依赖 <code>{row.blocked_by.join(", ")}</code>
                  </div>
                )}
                {row.reused && (row.reused_from_seq || row.reused_from_sha) && (
                  <div className="muted">
                    来源 <code>#{row.reused_from_seq ?? "—"}</code> ·{" "}
                    <code>{row.reused_from_sha ?? "—"}</code>
                  </div>
                )}
                {row.prior_pass_seq && row.prior_pass_sha && (
                  <div className="muted">
                    历史实跑 <code>#{row.prior_pass_seq}</code> · <code>{row.prior_pass_sha}</code>
                  </div>
                )}
                {row.waiver_id && (
                  <div className="muted">
                    豁免 <code>{row.waiver_id}</code> · 退出码 <code>{row.exit_code ?? "—"}</code>
                  </div>
                )}
              </td>
              <td>
                <State state={row.status} label={row.status === "waived" ? "失败已豁免" : undefined} />
              </td>
              {verification && <td>{row.duration_ms == null ? "—" : `${row.duration_ms} ms`}</td>}
              <td>
                <time>{timestamp(row.ts)}</time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </InteractionRegion>
  );
}
