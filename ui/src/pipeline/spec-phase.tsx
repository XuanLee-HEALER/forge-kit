import { InteractionRegion } from "../interaction-state";
import type { Stage } from "../contracts";
import { State } from "../components";
import type { DigTarget } from "../registry/types";
import { Fact, JsonFact, Section, StageEvidence, Status, TextList, Unknown } from "./shared";
import type { WorkflowData } from "./types";
import { specDrift } from "../shared/spec-drift";

export function SpecSection({
  stage,
  spec,
  openDig,
}: {
  spec: WorkflowData["spec"];
  openDig: (target: DigTarget) => void;
  stage?: Stage;
}) {
  const drift = specDrift(spec?.drift_detected, stage?.state);
  const unchecked = drift === "unchecked" || drift === "not_applicable";
  const driftUnknown = drift === "not_applicable" ? "不适用" : "未核验";
  return (
    <Section
      id="spec"
      title="Spec & Freeze"
      action={
        <button
          type="button"
          className="pipeline-evidence"
          onClick={() => openDig({ kind: "artifact", scope: "spec" })}
        >
          规格文件 ↗
        </button>
      }
    >
      <StageEvidence stage={stage} />
      {spec == null ? (
        <Unknown />
      ) : (
        <>
          <dl className="pipeline-facts">
            <Fact name="状态" value={<Status value={spec.state} />} />
            <Fact
              name="Freeze seq"
              value={
                spec.freeze_seq == null ? null : (
                  <button
                    type="button"
                    className="pipeline-evidence"
                    onClick={() => openDig({ kind: "event", seq: spec.freeze_seq! })}
                  >
                    #{spec.freeze_seq}
                  </button>
                )
              }
            />
            <Fact
              name="漂移"
              value={
                unchecked ? driftUnknown : <Status value={drift === "detected" ? "warning" : "healthy"} />
              }
            />
          </dl>
          <div className="pipeline-pair">
            <div>
              <h3>规格文件漂移</h3>
              <TextList items={spec.drifted_files} empty={unchecked ? driftUnknown : "无漂移文件"} />
            </div>
            <div>
              <h3>锁定测试漂移</h3>
              <TextList items={spec.drifted_locked_tests} empty={unchecked ? driftUnknown : "无漂移测试"} />
            </div>
          </div>
          {spec.repos == null ? (
            <Unknown />
          ) : (
            <InteractionRegion
              stateKey={JSON.stringify(["workflow.spec.repos", spec.freeze_seq])}
              className="pipeline-scroll"
            >
              <table>
                <thead>
                  <tr>
                    <th>仓库 / 分支</th>
                    <th>Amend seq</th>
                    <th>Evidence floor</th>
                    <th>Review floor</th>
                  </tr>
                </thead>
                <tbody>
                  {spec.repos.map((repo, index) => (
                    <tr key={index}>
                      <td>
                        <code>{repo.repo}</code>
                        <br />
                        <code>{repo.branch}</code>
                      </td>
                      <td>{repo.amend_seq ?? "未知"}</td>
                      <td>
                        <JsonFact value={repo.evidence_floor_seq} />
                      </td>
                      <td>
                        <JsonFact value={repo.review_floor_seq} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {spec.repos.length === 0 && <p className="muted">无仓库记录</p>}
            </InteractionRegion>
          )}
        </>
      )}
    </Section>
  );
}

export function PhaseSection({
  phase,
  openDig,
}: {
  phase: WorkflowData["phase"];
  openDig: (target: DigTarget) => void;
}) {
  const current = phase?.current;
  return (
    <Section id="phase" title="Phases & Checkpoints">
      {phase == null ? (
        <p className="muted">无阶段记录或历史未知</p>
      ) : (
        <>
          {current ? (
            <>
              <div className="pipeline-line">
                <strong>{current.title}</strong>
                <code>{current.phase_id}</code>
                <Status value={current.status} />
              </div>
              <dl className="pipeline-facts">
                <Fact name="Scope" value={current.scope} />
                <Fact name="Exit criteria" value={<TextList items={current.exit_criteria} />} />
                <Fact name="Freeze seq" value={current.freeze_seq} />
                <Fact name="Start seq" value={current.start_seq} />
                <Fact name="Checkpoint seq" value={current.checkpoint_seq} />
                <Fact name="Summary" value={current.summary} />
                <Fact name="Next" value={current.next} />
              </dl>
              <h3>Targets</h3>
              {current.targets.map((target, index) => (
                <div className="pipeline-line" key={index}>
                  <code>
                    {target.repo} / {target.branch}
                  </code>
                  <code>{target.base_sha}</code>
                </div>
              ))}
            </>
          ) : (
            <Unknown />
          )}
          <h3>Phase history</h3>
          {phase.history == null ? (
            <Unknown />
          ) : phase.history.length === 0 ? (
            <p className="muted">无阶段历史</p>
          ) : (
            phase.history.map((record) => (
              <div className="pipeline-round" key={record.start_seq}>
                <div className="pipeline-line">
                  <code>{record.phase_id}</code>
                  <strong>{record.title}</strong>
                  <Status value={record.status} />
                </div>
                <dl className="pipeline-facts">
                  <Fact name="Start seq" value={record.start_seq} />
                  <Fact name="Checkpoint seq" value={record.checkpoint_seq} />
                  <Fact name="Freeze seq" value={record.freeze_seq} />
                  <Fact name="Scope" value={record.scope} />
                  <Fact name="Exit criteria" value={<TextList items={record.exit_criteria} />} />
                  <Fact name="Summary" value={record.summary} />
                  <Fact name="Next" value={record.next} />
                </dl>
              </div>
            ))
          )}
          <h3>Effective targets</h3>
          {phase.targets == null ? (
            <Unknown />
          ) : (
            phase.targets.map((target, index) => (
              <div className="pipeline-round" key={index}>
                <code>
                  {target.repo} / {target.branch}
                </code>
                <dl className="pipeline-facts">
                  <Fact name="Base SHA" value={<code>{target.base_sha}</code>} />
                  <Fact name="有效评审起点" value={<code>{target.effective_base_sha}</code>} />
                  <Fact name="Review floor" value={target.review_floor_seq} />
                  {target.error && <Fact name="Error" value={target.error} />}
                </dl>
              </div>
            ))
          )}
          <h3>Checkpoints</h3>
          {phase.checkpoints == null ? (
            <Unknown />
          ) : phase.checkpoints.length === 0 ? (
            <p className="muted">无签收记录</p>
          ) : (
            <ol className="pipeline-history">
              {phase.checkpoints.map((checkpoint, index) => (
                <li key={index}>
                  <div className="pipeline-line">
                    <strong>{checkpoint.phase_id}</strong>
                    <button
                      type="button"
                      className="pipeline-evidence"
                      onClick={() => openDig({ kind: "event", seq: checkpoint.seq })}
                    >
                      #{checkpoint.seq}
                    </button>
                    <State
                      state={checkpoint.valid == null ? "unknown" : checkpoint.valid ? "pass" : "fail"}
                      label={
                        checkpoint.valid == null
                          ? "签收有效性未知"
                          : checkpoint.valid
                            ? "有效签收"
                            : "签收已失效"
                      }
                    />
                  </div>
                  <dl className="pipeline-facts">
                    <Fact
                      name="仓 / 分支"
                      value={
                        <code>
                          {checkpoint.repo} / {checkpoint.branch}
                        </code>
                      }
                    />
                    <Fact name="Freeze seq" value={checkpoint.freeze_seq} />
                    <Fact name="Base SHA" value={<code>{checkpoint.base_sha}</code>} />
                    <Fact name="Checkpoint SHA" value={<code>{checkpoint.checkpoint_sha}</code>} />
                    <Fact name="Reason" value={checkpoint.reason} />
                    <Fact name="Verify seq" value={checkpoint.verification_seq} />
                    <Fact name="Review seqs" value={checkpoint.review_seqs.join(", ")} />
                  </dl>
                </li>
              ))}
            </ol>
          )}
          <h3>Pivots</h3>
          {phase.pivots == null ? (
            <Unknown />
          ) : phase.pivots.length === 0 ? (
            <p className="muted">无调整记录</p>
          ) : (
            <ol className="pipeline-history">
              {phase.pivots.map((pivot) => (
                <li key={pivot.seq}>
                  <div className="pipeline-line">
                    <strong>
                      {pivot.from_phase_id} → {pivot.to_phase_id}
                    </strong>
                    {phase.history == null && <Status value="PIVOTED" />}
                    <button
                      type="button"
                      className="pipeline-evidence"
                      onClick={() => openDig({ kind: "event", seq: pivot.seq })}
                    >
                      #{pivot.seq}
                    </button>
                  </div>
                  <p>{pivot.reason}</p>
                  <dl className="pipeline-facts">
                    <Fact name="Superseded decision seqs" value={pivot.superseded_decision_seqs.join(", ")} />
                    <Fact name="Invalidate checkpoints" value={String(pivot.invalidate_checkpoints)} />
                  </dl>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </Section>
  );
}
