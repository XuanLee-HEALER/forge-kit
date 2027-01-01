import type { ReactNode } from "react";
import { InteractionDetails, useInteractionPosition } from "../interaction-state";
import type { TaskDetail } from "../contracts";
import { SpecGate, MilestoneTimeline } from "../modules/task-summary";
import { AdvancementHistory, ApprovalHistory } from "../modules/task-summary-history";
import { ClosureNote, HistoryHint, TaskEvidenceHistory } from "../modules/evidence-history";
import { taskHref } from "../client";
import type { DigTarget } from "../registry/types";
import { ReviewSection } from "./review";
import { BindingFacts, Fact, JsonFact, Status, TextList, Unknown } from "./shared";
import { PhaseSection, SpecSection } from "./spec-phase";
import type { WorkflowData } from "./types";
import { VerifySection, ShipSection } from "./verify-ship";
import { validateWorkflow } from "./validate";

export type { WorkflowData } from "./types";
export { validateWorkflow } from "./validate";

const nodes = [
  { id: "spec", label: "Spec & Freeze" },
  { id: "phase", label: "Phases & Checkpoints" },
  { id: "review", label: "Review" },
  { id: "verify", label: "Verify" },
  { id: "ship", label: "Ship & Gaps" },
];

export function Workflow({
  data,
  instanceId,
  taskId,
  openDig,
  detail,
  detailOpen,
  setDetailOpen,
  detailStatus,
}: {
  data: WorkflowData;
  instanceId: string;
  taskId: string;
  openDig: (target: DigTarget) => void;
  detail?: TaskDetail;
  detailOpen: boolean;
  setDetailOpen: (open: boolean) => void;
  detailStatus?: ReactNode;
}) {
  const detailPosition = useInteractionPosition<HTMLDetailsElement>("workflow.complete", "summary");
  if (!validateWorkflow(data) || data.task.task_id !== taskId)
    return <p role="alert">工作流响应无法核验。请重新加载。</p>;
  const openEvent = (seq: number) => openDig({ kind: "event", seq });
  return (
    <div className="pipeline">
      <header className="task-heading pipeline-header">
        <div className="pipeline-line">
          <code className="muted">{data.task.task_id}</code>
          <Status value={data.task.status} />
        </div>
        <div className="pipeline-title">
          <h1>{data.task.title}</h1>
          <div className="pipeline-readiness">
            <span className="muted">Readiness</span> <Status value={data.readiness?.state} />
          </div>
        </div>
        {data.closure && <ClosureNote closure={data.closure} />}
        <div className="pipeline-relations">
          {data.parent ? (
            <p>
              父任务{" "}
              <a href={taskHref(instanceId, data.parent.task_id)}>
                {data.parent.title} · <code>{data.parent.task_id}</code>
              </a>{" "}
              <Status value={data.parent.status} />
            </p>
          ) : (
            data.task.parent_task_id && (
              <p>
                父任务 <code>{data.task.parent_task_id}</code>
              </p>
            )
          )}
          {data.children == null ? (
            <Unknown />
          ) : (
            data.children.length > 0 && (
              <InteractionDetails stateKey="workflow.children">
                <summary>子任务 ({data.children.length})</summary>
                {data.children.map((child) => (
                  <div className="pipeline-child" key={child.task_id}>
                    <div className="pipeline-line">
                      <a href={taskHref(instanceId, child.task_id)}>
                        {child.title} · <code>{child.task_id}</code>
                      </a>
                      <Status value={child.status} />
                    </div>
                    <dl className="pipeline-facts">
                      <Fact name="已接收" value={<TextList items={child.absorbed} />} />
                      <Fact name="已放弃" value={<TextList items={child.discarded} />} />
                      <Fact name="待接收" value={<TextList items={child.pending} />} />
                      {child.pending_without_repos && <Fact name="接收状态" value="无仓库挂载，待接收" />}
                    </dl>
                  </div>
                ))}
              </InteractionDetails>
            )
          )}
        </div>
        <div className="pipeline-bindings">
          {data.task_repos == null ? (
            <Unknown />
          ) : data.task_repos.length === 0 ? (
            <p className="muted">无仓库挂载</p>
          ) : (
            data.task_repos.map((repo, index) => (
              <div key={index}>
                <dl className="pipeline-facts pipeline-binding-row">
                  <Fact
                    name="仓 / 分支"
                    value={
                      <>
                        <code>{repo.repo ?? "未知"}</code>
                        <br />
                        <code>{repo.branch ?? "未知"}</code>
                      </>
                    }
                  />
                  <Fact name="Head SHA" value={repo.head_sha == null ? null : <code>{repo.head_sha}</code>} />
                  <Fact name="Base SHA" value={repo.base_sha == null ? null : <code>{repo.base_sha}</code>} />
                  <Fact name="Freeze seq" value={repo.freeze_seq} />
                  <Fact name="Source" value={repo.source} />
                </dl>
              </div>
            ))
          )}
        </div>
        {data.evidence_summary && (
          <TaskEvidenceHistory stateKey="workflow.history" summary={data.evidence_summary} />
        )}
        {data.readiness && (
          <InteractionDetails stateKey="workflow.readiness" className="pipeline-readiness-detail">
            <summary>就绪详情</summary>
            <TextList items={data.readiness.missing} />
            {data.readiness.attachments?.map((attachment) => (
              <div
                className="pipeline-round"
                key={JSON.stringify([
                  attachment.repo,
                  attachment.branch,
                  attachment.head_sha,
                  attachment.freeze_seq,
                ])}
              >
                <BindingFacts binding={attachment} />
                <Status value={attachment.state} />
                <TextList items={attachment.result?.missing} />
                {attachment.reason && <p>{attachment.reason}</p>}
                {attachment.result && (
                  <InteractionDetails
                    stateKey={JSON.stringify([
                      "workflow.readiness.record",
                      attachment.repo,
                      attachment.branch,
                      attachment.head_sha,
                      attachment.freeze_seq,
                    ])}
                  >
                    <summary>完整就绪记录</summary>
                    <JsonFact value={attachment.result} />
                  </InteractionDetails>
                )}
              </div>
            ))}
          </InteractionDetails>
        )}
        {data.attachment_evidence?.length ? (
          <InteractionDetails stateKey="workflow.attachmentHistory" className="pipeline-readiness-detail">
            <summary>仓库历史取证</summary>
            {data.attachment_evidence.map((entry) => (
              <div key={JSON.stringify([entry.repo, entry.branch])}>
                <code>
                  {entry.repo} · {entry.branch}
                </code>
                {(["review", "verify", "fat"] as const).map((kind) => (
                  <HistoryHint kind={kind} history={entry.evidence_summary[kind]} expanded key={kind} />
                ))}
              </div>
            ))}
          </InteractionDetails>
        ) : null}
        <nav className="pipeline-nav" aria-label="工作流五节点">
          {nodes.map((node) => (
            <button
              type="button"
              key={node.id}
              onClick={() => {
                const section = document.getElementById(`workflow-${node.id}`);
                const gate = section?.querySelector<HTMLDetailsElement>(".pipeline-stage-evidence");
                if (gate) gate.open = true;
                section?.focus({ preventScroll: true });
                section?.scrollIntoView({ block: "start" });
              }}
            >
              {node.label}
              <span aria-hidden="true">↓</span>
            </button>
          ))}
        </nav>
        <nav className="pipeline-deep" aria-label="详细证据">
          <button type="button" className="pipeline-evidence" onClick={() => openDig({ kind: "event" })}>
            账本事件 ↗
          </button>
          <button
            type="button"
            className="pipeline-evidence"
            onClick={() => openDig({ kind: "artifact", scope: "run" })}
          >
            运行产物 ↗
          </button>
        </nav>
      </header>
      <details ref={detailPosition} className="pipeline-stage-evidence" open={detailOpen}>
        <summary
          onClick={(event) => {
            event.preventDefault();
            setDetailOpen(!detailOpen);
          }}
        >
          完整任务证据
        </summary>
        {detailOpen && (
          <>
            {detailStatus}
            {detail?.task.task_id === taskId && (
              <>
                <SpecGate detail={detail} openDig={openDig} />
                <AdvancementHistory detail={detail} />
                <ApprovalHistory approvals={detail.approvals} />
                <MilestoneTimeline
                  task={detail}
                  instanceId={instanceId}
                  taskId={taskId}
                  openDig={openDig}
                  open
                  revision={0}
                />
              </>
            )}
          </>
        )}
      </details>
      <div className="pipeline-sections">
        <SpecSection
          spec={data.spec}
          openDig={openDig}
          stage={data.stages?.find((stage) => stage.id === "spec")}
        />
        <PhaseSection phase={data.phase} openDig={openDig} />
        <ReviewSection
          groups={data.review}
          openEvent={openEvent}
          stage={data.stages?.find((stage) => stage.id === "review")}
        />
        <VerifySection
          verify={data.verify}
          openEvent={openEvent}
          stage={data.stages?.find((stage) => stage.id === "verify")}
        />
        <ShipSection
          ship={data.ship}
          gaps={data.gaps}
          openEvent={openEvent}
          stage={data.stages?.find((stage) => stage.id === "ship")}
        />
      </div>
    </div>
  );
}
