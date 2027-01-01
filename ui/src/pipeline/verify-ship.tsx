import { InteractionRegion } from "../interaction-state";
import type { Stage } from "../contracts";
import { timestamp } from "../components";
import {
  BindingFacts,
  EvidenceLink,
  Fact,
  Section,
  StageEvidence,
  Status,
  TextList,
  Unknown,
} from "./shared";
import type { VerifyRound, WorkflowData } from "./types";

function VerificationRound({
  round,
  latest,
  openEvent,
}: {
  round: VerifyRound;
  latest: boolean;
  openEvent: (seq: number) => void;
}) {
  return (
    <article className="pipeline-group">
      <div className="pipeline-line">
        <strong>{latest ? "Latest · 最近一轮" : "History · 历史轮次"}</strong>
        <Status value={round.status} />
        <EvidenceLink receipt={round} onOpen={openEvent} />
      </div>
      <BindingFacts binding={round} />
      {round.summary != null && <p className="pipeline-summary">{round.summary}</p>}
      <dl className="pipeline-facts">
        <Fact name="Verification scope" value={round.verification_scope} />
        <Fact name="Profile" value={round.verification_profile} />
        <Fact name="Selected stages" value={<TextList items={round.selected_stages} />} />
      </dl>
      {round.stages == null ? (
        <Unknown />
      ) : round.stages.length === 0 ? (
        <p className="muted">无执行阶段记录</p>
      ) : (
        <InteractionRegion
          stateKey={JSON.stringify(["workflow.verify.stages", round.seq])}
          className="pipeline-scroll"
        >
          <table className="pipeline-verify-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Result</th>
                <th>Duration (ms)</th>
                <th>Attempts</th>
                <th>Evidence / Detail</th>
              </tr>
            </thead>
            <tbody>
              {round.stages.map((stage, index) => (
                <tr key={index}>
                  <td>
                    <code>{stage.stage}</code>
                  </td>
                  <td>
                    <Status value={stage.status} />
                    {stage.flaky_recovered === true && <div className="muted">flaky_recovered</div>}
                  </td>
                  <td>{stage.duration_ms == null ? "未知" : `${stage.duration_ms} ms`}</td>
                  <td>{stage.attempts ?? "未知"}</td>
                  <td>
                    <dl className="pipeline-facts">
                      {stage.status === "reused" || stage.reused_from_sha != null ? (
                        <Fact
                          name="Reused from SHA"
                          value={stage.reused_from_sha == null ? null : <code>{stage.reused_from_sha}</code>}
                        />
                      ) : null}
                      {stage.reused_from_seq != null && (
                        <Fact
                          name="来源"
                          value={
                            <button
                              type="button"
                              className="pipeline-evidence"
                              onClick={() => openEvent(stage.reused_from_seq!)}
                            >
                              #{stage.reused_from_seq}
                            </button>
                          }
                        />
                      )}
                      {stage.blocked_by != null && (
                        <Fact name="依赖" value={<code>{stage.blocked_by.join(", ")}</code>} />
                      )}
                      {stage.waiver_id != null && (
                        <Fact
                          name="豁免"
                          value={
                            <>
                              <code>{stage.waiver_id}</code> · 退出码 <code>{stage.exit_code ?? "未知"}</code>
                            </>
                          }
                        />
                      )}
                      <Fact name="Scope" value={stage.verification_scope} />
                      <Fact name="Profile" value={stage.verification_profile} />
                      {stage.reason != null && <Fact name="Reason" value={stage.reason} />}
                      {stage.non_inherited_reason != null && (
                        <Fact
                          name="Non-inherited reason"
                          value={
                            <span className="non-inherited-diagnostic">
                              <code>{stage.non_inherited_reason}</code>
                              {stage.non_inherited_detail && <span> {stage.non_inherited_detail}</span>}
                            </span>
                          }
                        />
                      )}
                      {stage.non_inherited_reason == null && stage.non_inherited_detail != null && (
                        <Fact name="Non-inherited detail" value={stage.non_inherited_detail} />
                      )}
                    </dl>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </InteractionRegion>
      )}
      <h3>Selection</h3>
      {round.selection == null ? (
        <Unknown />
      ) : round.selection.length === 0 ? (
        <p className="muted">无选择调整记录</p>
      ) : (
        <InteractionRegion
          stateKey={JSON.stringify(["workflow.verify.selection", round.seq])}
          className="pipeline-scroll"
        >
          <table className="pipeline-selection-table">
            <thead>
              <tr>
                <th>Stage</th>
                <th>Result</th>
                <th>Duration (ms)</th>
                <th>Reason</th>
              </tr>
            </thead>
            <tbody>
              {round.selection.map((row, index) => (
                <tr key={index}>
                  <td>
                    <code>{row.stage}</code>
                  </td>
                  <td>
                    <Status value={row.status} />
                  </td>
                  <td>{row.duration_ms == null ? "未知" : `${row.duration_ms} ms`}</td>
                  <td>
                    {row.reason ?? "未知"}
                    {(row.prior_pass_seq != null || row.prior_pass_sha != null) && (
                      <div className="muted">
                        历史实跑{" "}
                        {row.prior_pass_seq == null ? (
                          "未知"
                        ) : (
                          <button
                            type="button"
                            className="pipeline-evidence"
                            onClick={() => openEvent(row.prior_pass_seq!)}
                          >
                            #{row.prior_pass_seq}
                          </button>
                        )}{" "}
                        · <code>{row.prior_pass_sha ?? "未知"}</code>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </InteractionRegion>
      )}
    </article>
  );
}

export function VerifySection({
  stage,
  verify,
  openEvent,
}: {
  verify: WorkflowData["verify"];
  openEvent: (seq: number) => void;
  stage?: Stage;
}) {
  return (
    <Section id="verify" title="Verify">
      <StageEvidence stage={stage} />
      {verify == null ? (
        <Unknown />
      ) : (
        <>
          {verify.latest == null ? (
            <p className="muted">最近验证轮次未知</p>
          ) : (
            <VerificationRound round={verify.latest} latest openEvent={openEvent} />
          )}
          <h3>History · 历史记录</h3>
          {verify.history == null ? (
            <Unknown />
          ) : verify.history.length === 0 ? (
            <p className="muted">无历史记录</p>
          ) : (
            verify.history.map((round) =>
              round.seq === verify.latest?.seq ? (
                <p className="muted" key={round.seq}>
                  <code>#{round.seq}</code> · 已在最近一轮展示
                </p>
              ) : (
                <VerificationRound key={round.seq} round={round} latest={false} openEvent={openEvent} />
              ),
            )
          )}
        </>
      )}
    </Section>
  );
}

export function ShipSection({
  stage,
  ship,
  gaps,
  openEvent,
}: {
  ship: WorkflowData["ship"];
  gaps: WorkflowData["gaps"];
  openEvent: (seq: number) => void;
  stage?: Stage;
}) {
  return (
    <Section id="ship" title="Ship & Gaps">
      <StageEvidence stage={stage} endpoint={ship?.endpoint ?? undefined} />
      {ship == null ? (
        <Unknown />
      ) : (
        <>
          <dl className="pipeline-facts">
            <Fact name="Endpoint" value={ship.endpoint} />
            <Fact name="交付阶段" value={<Status value={ship.stage?.state} />} />
            <Fact name="交付阶段缺口" value={<TextList items={ship.stage?.missing} />} />
          </dl>
          <h3>Delivery receipts · 交付回执</h3>
          {ship.receipts == null ? (
            <Unknown />
          ) : ship.receipts.length === 0 ? (
            <p className="muted">无回执记录</p>
          ) : (
            ship.receipts.map((receipt) => (
              <div className="pipeline-round" key={receipt.seq}>
                <div className="pipeline-line">
                  <strong>{receipt.stage}</strong>
                  <Status value={receipt.status} />
                  <EvidenceLink receipt={receipt} onOpen={openEvent} />
                </div>
                <BindingFacts binding={receipt} />
                <p>{receipt.summary ?? "摘要未知"}</p>
              </div>
            ))
          )}
        </>
      )}
      <div className="pipeline-pair">
        <div>
          <h3>Missing · 缺口</h3>
          <TextList items={gaps?.missing} empty="无缺口记录" />
        </div>
        <div>
          <h3>Blockers · 未关闭阻断</h3>
          {gaps?.blockers == null ? (
            <Unknown />
          ) : gaps.blockers.length === 0 ? (
            <p className="muted">无未关闭阻断</p>
          ) : (
            gaps.blockers.map((blocker) => (
              <article className="pipeline-attention" key={blocker.blocker_id}>
                <div className="pipeline-line">
                  <Status value="blocked" />
                  <code>{blocker.blocker_id}</code>
                </div>
                <p>{blocker.summary}</p>
                <small className="muted">
                  {timestamp(blocker.opened_at)} · {blocker.status}
                </small>
              </article>
            ))
          )}
        </div>
      </div>
      <h3>Approvals · 审批</h3>
      {gaps?.approvals == null ? (
        <Unknown />
      ) : gaps.approvals.length === 0 ? (
        <p className="muted">无待审批记录</p>
      ) : (
        gaps.approvals.map((approval) => (
          <article className="pipeline-attention" key={`${approval.kind}:${approval.id}`}>
            <div className="pipeline-line">
              <Status value={approval.status} />
              <code>
                {approval.kind} · {approval.id}
              </code>
            </div>
            <p>{approval.title}</p>
            <small className="muted">{timestamp(approval.ts)}</small>
          </article>
        ))
      )}
    </Section>
  );
}
