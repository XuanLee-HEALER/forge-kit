import { ChevronDown, FileText, ListTree } from "../icons";
import { useState } from "preact/hooks";
import { taskHref } from "../client";
import {
  BindingLine,
  DataBlock,
  Empty,
  GateStatus,
  GoIcon,
  Section,
  stageNames,
  State,
  timestamp,
} from "../components";
import type { ChildTask, Evidence, PhaseProjection, TaskDetail } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { ClosureNote, gateEvidence, HistoryHint } from "./evidence-history";

function Missing({ values }: { values: string[] }) {
  return (
    values.length > 0 && (
      <ul class="gap-list">
        {values.map((reason, index) => (
          <li key={index}>{reason}</li>
        ))}
      </ul>
    )
  );
}

function ChildDisposition({ child }: { child: ChildTask }) {
  const groups = [
    { label: "已吸收", repos: child.absorbed, state: "absorbed" },
    { label: "已丢弃", repos: child.discarded, state: "discarded" },
    {
      label: child.status === "CLOSED" ? "待吸收" : "仓库范围",
      repos: child.pending,
      state: child.status === "CLOSED" ? "pending" : "scope",
    },
  ];
  return (
    <div class="child-dispositions">
      {groups
        .filter(({ repos }) => repos.length > 0)
        .map(({ label, repos, state }) => (
          <span class="child-disposition" data-disposition={state} key={state}>
            {label} <code>{repos.join("、")}</code>
          </span>
        ))}
      {child.pending_without_repos && (
        <span class="child-disposition" data-disposition="pending">
          无仓待处理
        </span>
      )}
    </div>
  );
}

/** Show every direct child and its ledger dispositions from the loaded task detail. */
export function ChildrenOverview({ instanceId, task }: Pick<ModuleProps, "instanceId" | "task">) {
  if (!task?.children?.length) return null;
  return (
    <Section title="子任务" label={<span class="count">{task.children.length}</span>}>
      <ul class="child-task-list">
        {task.children.map((child) => (
          <li key={child.task_id}>
            <a class="child-task-link" href={taskHref(instanceId, child.task_id)}>
              <GoIcon />
              <span>
                <strong>{child.title}</strong>
                <code>{child.task_id}</code>
              </span>
            </a>
            <State state={child.status} />
            <ChildDisposition child={child} />
          </li>
        ))}
      </ul>
    </Section>
  );
}

const bindingKey = (repo: string, branch: string) => JSON.stringify([repo, branch]);

/** Render gate evidence from the task observation and preserve each stage's expansion in the shell. */
export function GateMatrix({ task: detail, openDig, gateOpen, toggleGate }: ModuleProps) {
  if (!detail) return null;
  const { closure, readiness } = detail;
  if (detail.task.status === "ABANDONED" || (closure && closure.status !== "available"))
    return (
      <Section title="历史记录">
        {closure && <ClosureNote closure={closure} />}
        {detail.phase && <PhaseHistory phase={detail.phase} />}
        <div class="gate-extras">
          <details>
            <summary>评审记录</summary>
            <ReviewGate detail={detail} />
          </details>
          <details>
            <summary>验证记录</summary>
            <EvidenceTable evidence={detail.verification} />
          </details>
          <details>
            <summary>交付记录</summary>
            <EvidenceTable evidence={detail.delivery} />
          </details>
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
      <div class="gate-list">
        {detail.stages.map((stage) => {
          const kind = gateEvidence(stage.id);
          const taskHistory = kind && detail.evidence_summary?.[kind];
          return (
            <details
              id={`gate-${stage.id}`}
              key={stage.id}
              class="gate"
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
                <span class="mono muted">{stage.missing.length} 项缺口</span>
                <ChevronDown size={17} />
              </summary>
              <div class="gate-content">
                <Missing values={stage.missing} />
                {taskHistory && kind && (
                  <div class="gate-task-history">
                    <HistoryHint kind={kind} history={taskHistory} expanded />
                  </div>
                )}
                {stage.attachments.map((binding, index) => {
                  const history =
                    kind && attachmentHistory.get(bindingKey(binding.repo, binding.branch))?.[kind];
                  return (
                    <div class="gate-binding" key={index}>
                      <div class="gate-binding-header">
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
                {stage.id === "verify" && <EvidenceTable evidence={detail.verification} />}
                {stage.id === "ship" && <EvidenceTable evidence={detail.delivery} />}
              </div>
            </details>
          );
        })}
      </div>
      <div class="gate-extras">
        {readiness && (
          <details>
            <summary>就绪详情</summary>
            <Missing values={readiness.missing} />
            {readiness.attachments.length === 0 && (
              <p class="muted">{closure ? "没有仓库挂载。" : "没有可核对的仓库挂载。"}</p>
            )}
            {readiness.attachments.map((binding, index) => (
              <div class="gate-binding" key={index}>
                <div class="gate-binding-header">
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
                  <details>
                    <summary>{closure ? "关账就绪记录" : "完整就绪记录"}</summary>
                    <DataBlock value={binding.result} />
                  </details>
                )}
              </div>
            ))}
          </details>
        )}
        <AdvancementHistory detail={detail} />
        <ApprovalHistory approvals={detail.approvals} />
      </div>
    </Section>
  );
}

/** Render only the ledger's resolved phase history and checkpoint validity. */
function PhaseHistory({ phase }: { phase: PhaseProjection }) {
  return (
    <details open class="gate-binding">
      <summary>
        Phase · 阶段 {phase.current.phase_id} · {phase.current.status}
      </summary>
      <ul class="plain-list">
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
        <div key={bindingKey(target.repo, target.branch)} class="gate-binding">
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
    </details>
  );
}

const advancementWitness = {
  current: "当前检查",
  close: "关账见证",
  ship: "交付见证",
  unchecked: "未校验",
};

function AdvancementHistory({ detail }: { detail: TaskDetail }) {
  const records = detail.evidence_advancements ?? [];
  if (!records.length) return detail.closure ? <p class="muted">档案中无证据递进记录。</p> : null;
  return (
    <details open>
      <summary>证据递进</summary>
      {records.map((record) => (
        <details key={record.seq} class="gate-binding">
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
        </details>
      ))}
    </details>
  );
}

function ApprovalHistory({ approvals }: { approvals: TaskDetail["approvals"] }) {
  return (
    <details>
      <summary>审批</summary>
      {approvals.length === 0 ? (
        <p class="muted">没有待处理的审批。</p>
      ) : (
        <ul class="plain-list">
          {approvals.map((item, index) => (
            <li key={index}>
              <strong>{item.title}</strong> <code>{item.id}</code> <State state={item.status} />
              <time>{timestamp(item.ts)}</time>
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}

function SpecGate({ detail, openDig }: { detail: TaskDetail; openDig: ModuleProps["openDig"] }) {
  const { closure, spec, assumptions, tech_stack: techStack } = detail;
  if (!spec) return null;
  const lockedTests = Object.keys(spec.locked_test_files ?? {});
  const specState = detail.stages.find(({ id }) => id === "spec")?.state;
  let drift = spec.drift_detected ? "已发现" : "未发现";
  if (closure && !spec.drift_detected && specState !== "pass")
    drift = specState === "not_applicable" ? "不适用" : "未核验";
  return (
    <div class="spec-gate">
      <div class="spec-meta">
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
        <button class="control" type="button" onClick={() => openDig({ kind: "artifact", scope: "spec" })}>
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
        <details>
          <summary>锁定测试文件</summary>
          <Missing values={lockedTests} />
        </details>
      )}
      <details>
        <summary>假设与缺失输入</summary>
        <DataBlock value={assumptions} />
      </details>
      <details>
        <summary>技术栈核对</summary>
        <DataBlock value={techStack} />
      </details>
    </div>
  );
}

function ReviewGate({ detail }: { detail: TaskDetail }) {
  if (detail.reviews.length === 0) return <p class="muted">没有评审记录。</p>;
  return (
    <div class="plain-list">
      {detail.reviews.map((review, index) => {
        const reportRoles =
          review.recorded === null
            ? [...new Set(review.result?.flatMap(({ role }) => (role ? [role] : [])))]
            : [];
        return (
          <div class="gate-binding" key={index}>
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
                <ul class="plain-list">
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
              <details>
                <summary>评审结果</summary>
                <DataBlock value={review.result} />
              </details>
            )}
          </div>
        );
      })}
    </div>
  );
}

function EvidenceTable({ evidence }: { evidence: Evidence[] }) {
  if (evidence.length === 0) return <p class="muted">没有回执记录。</p>;
  return (
    <div class="table-scroll" role="region" aria-label="门禁回执" tabIndex={0}>
      <table class="table data-table evidence-table">
        <caption>回执记录</caption>
        <thead>
          <tr>
            <th>仓库与版本</th>
            <th>阶段</th>
            <th>回执状态</th>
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
                {row.summary && <div class="muted">{row.summary}</div>}
                {row.blocked_by && (
                  <div class="muted">
                    依赖 <code>{row.blocked_by.join(", ")}</code>
                  </div>
                )}
                {row.reused && (row.reused_from_seq || row.reused_from_sha) && (
                  <div class="muted">
                    来源 <code>#{row.reused_from_seq ?? "—"}</code> ·{" "}
                    <code>{row.reused_from_sha ?? "—"}</code>
                  </div>
                )}
                {row.waiver_id && (
                  <div class="muted">
                    豁免 <code>{row.waiver_id}</code> · 退出码 <code>{row.exit_code ?? "—"}</code>
                  </div>
                )}
              </td>
              <td>
                <State state={row.status} label={row.status === "waived" ? "失败已豁免" : undefined} />
              </td>
              <td>
                <time>{timestamp(row.ts)}</time>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Render task milestones from the shared detail snapshot, with exact event navigation. */
export function MilestoneTimeline({ task, openDig }: ModuleProps) {
  const [filter, setFilter] = useState("");
  if (!task) return null;
  const { milestones } = task;
  const types = new Set<string>();
  const evidenceKinds = new Set<string>();
  for (const item of milestones) {
    types.add(item.event_type);
    if (item.kind) evidenceKinds.add(item.kind);
  }
  const items = milestones.filter(
    (item) => !filter || item.event_type === filter || (item.kind && `evidence:${item.kind}` === filter),
  );
  return (
    <Section
      title="关键里程碑"
      label={
        <select
          class="control"
          aria-label="里程碑类型"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)}
        >
          <option value="">全部类型</option>
          {[...types].sort().map((type) => (
            <option key={type}>{type}</option>
          ))}
          {evidenceKinds.size > 0 && (
            <optgroup label="EVIDENCE_CAPTURED">
              {[...evidenceKinds].sort().map((kind) => (
                <option key={kind} value={`evidence:${kind}`}>
                  {kind}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      }
    >
      {items.length === 0 ? (
        <Empty>没有符合条件的里程碑。</Empty>
      ) : (
        <ol class="timeline-list">
          {items.map((item) => (
            <li key={item.seq}>
              <div class="timeline-meta">
                <time>{timestamp(item.ts)}</time>
                <code>#{item.seq}</code>
              </div>
              <div class="timeline-entry">
                <div>
                  <code>{item.event_type}</code> {item.kind && <code>{item.kind}</code>}{" "}
                  {item.status && <State state={item.status} />}
                </div>
                {item.summary && <p>{item.summary}</p>}
                {item.repo && <BindingLine repo={item.repo} branch={item.branch} sha={item.sha} />}
                <div class="timeline-actions">
                  <button
                    class="control"
                    type="button"
                    onClick={() => openDig({ kind: "event", seq: item.seq })}
                  >
                    <ListTree size={15} />
                    原始事件
                  </button>
                  {item.event_type.startsWith("SPEC_") && (
                    <button
                      class="control"
                      type="button"
                      onClick={() => openDig({ kind: "artifact", scope: "spec" })}
                    >
                      <FileText size={15} />
                      规格文件
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
