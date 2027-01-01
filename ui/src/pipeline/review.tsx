import { InteractionRegion } from "../interaction-state";
import { InteractionDetails } from "../interaction-state";
import type { Stage } from "../contracts";
import {
  BindingFacts,
  EvidenceLink,
  Fact,
  JsonFact,
  Section,
  StageEvidence,
  Status,
  TextList,
  Unknown,
} from "./shared";
import type { ReviewGroup, ReviewRound, ReviewWaiver } from "./types";

function Waiver({ waiver }: { waiver: ReviewWaiver }) {
  return (
    <div className="pipeline-waiver">
      <div className="pipeline-line">
        <code>{waiver.waiver_id}</code>
        <Status
          value={waiver.effective === true && waiver.status === "APPROVED" ? "waived" : waiver.status}
        />
      </div>
      <dl className="pipeline-facts">
        <Fact
          name="原评审 / 角色"
          value={
            <code>
              #{waiver.review_seq} · {waiver.role}
            </code>
          }
        />
        <Fact name="Status" value={waiver.status} />
        <Fact name="Disposition" value={waiver.disposition} />
        <Fact name="Risk" value={waiver.risk} />
        <Fact name="Reason" value={waiver.reason} />
        <Fact name="Revisit" value={waiver.revisit} />
        <Fact name="Approval seq" value={waiver.approval_seq} />
        <Fact name="Effective" value={waiver.effective == null ? null : String(waiver.effective)} />
      </dl>
    </div>
  );
}

function Round({ round, openEvent }: { round: ReviewRound; openEvent: (seq: number) => void }) {
  return (
    <article className="pipeline-round">
      <div className="pipeline-line">
        <strong>{round.role ?? "未知角色"}</strong>
        <Status value={round.status} />
        {round.report_status && round.report_status !== round.status && (
          <Status value={round.report_status} />
        )}
        <EvidenceLink receipt={round} onOpen={openEvent} />
      </div>
      <p className="pipeline-summary">{round.summary ?? "摘要未知"}</p>
      <dl className="pipeline-facts">
        <Fact name="Freeze seq" value={round.freeze_seq} />
        <Fact name="Head SHA" value={round.head_sha == null ? null : <code>{round.head_sha}</code>} />
        <Fact name="未闭问题" value={<TextList items={round.open_issues} empty="无记录" />} />
        <Fact name="Blocker" value={<JsonFact value={round.blocker} />} />
      </dl>
      <h4>Review waivers · 评审豁免</h4>
      {round.review_waivers == null ? (
        <Unknown />
      ) : round.review_waivers.length === 0 ? (
        <span className="muted">无豁免记录</span>
      ) : (
        round.review_waivers.map((waiver) => <Waiver key={waiver.waiver_id} waiver={waiver} />)
      )}
    </article>
  );
}

function RoleMatrix({ group }: { group: ReviewGroup }) {
  const roles = [...new Set([...(group.required_roles ?? []), ...(group.recorded_roles ?? [])])];
  if (!roles.length)
    return (
      <dl className="pipeline-facts">
        <Fact name="Required roles" value={<TextList items={group.required_roles} />} />
        <Fact name="Recorded roles" value={<TextList items={group.recorded_roles} />} />
      </dl>
    );
  return (
    <InteractionRegion
      stateKey={JSON.stringify([
        "workflow.review.roles",
        group.repo,
        group.branch,
        group.head_sha,
        group.freeze_seq,
      ])}
      className="pipeline-scroll"
    >
      <table>
        <thead>
          <tr>
            <th>Role</th>
            <th>Required</th>
            <th>Recorded</th>
          </tr>
        </thead>
        <tbody>
          {roles.map((role) => (
            <tr key={role}>
              <td>
                <code>{role}</code>
              </td>
              <td>
                {group.required_roles == null ? "未知" : group.required_roles.includes(role) ? "必需" : "—"}
              </td>
              <td>
                {group.recorded_roles == null
                  ? "未知"
                  : group.recorded_roles.includes(role)
                    ? "已记录"
                    : "未记录"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </InteractionRegion>
  );
}

export function ReviewSection({
  stage,
  groups,
  openEvent,
}: {
  groups: ReviewGroup[] | null;
  openEvent: (seq: number) => void;
  stage?: Stage;
}) {
  return (
    <Section id="review" title="Review">
      <StageEvidence stage={stage} />
      {groups == null ? (
        <Unknown />
      ) : groups.length === 0 ? (
        <p className="muted">无评审记录</p>
      ) : (
        groups.map((group) => (
          <div
            className="pipeline-group"
            key={JSON.stringify([group.repo, group.branch, group.head_sha, group.freeze_seq])}
          >
            <BindingFacts binding={group} />
            <RoleMatrix group={group} />
            {group.result != null && (
              <InteractionDetails
                stateKey={JSON.stringify([
                  "workflow.review.result",
                  group.repo,
                  group.branch,
                  group.head_sha,
                  group.freeze_seq,
                ])}
              >
                <summary>评审结果</summary>
                <JsonFact value={group.result} />
              </InteractionDetails>
            )}
            {group.rounds == null ? (
              <Unknown />
            ) : group.rounds.length === 0 ? (
              <p className="muted">无轮次记录</p>
            ) : (
              group.rounds.map((round) => <Round key={round.seq} round={round} openEvent={openEvent} />)
            )}
          </div>
        ))
      )}
    </Section>
  );
}
