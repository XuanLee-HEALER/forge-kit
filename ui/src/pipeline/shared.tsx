import type { ReactNode } from "react";
import { InteractionDetails } from "../interaction-state";
import { GateStatus, State, timestamp } from "../components";
import type { Stage } from "../contracts";
import type { Binding, Receipt } from "./types";

const labels: Record<string, string> = {
  pass: "通过 · pass",
  fail: "失败 · fail",
  reused: "已复用 · reused",
  retried: "重试恢复 · retried",
  waived: "失败已豁免 · waived",
  blocked: "阻断 · blocked",
  incomplete: "未完成 · incomplete",
  skipped: "跳过 · skipped",
  narrowed: "缩减 · narrowed",
};

export function Status({ value }: { value: string | null | undefined }) {
  return <State state={value ?? "unknown"} label={value == null ? undefined : labels[value]} />;
}

export function Unknown() {
  return <span className="muted">未知 / 待刷新</span>;
}

export function Fact({ name, value }: { name: string; value: ReactNode }) {
  return (
    <div className="pipeline-fact">
      <dt>{name}</dt>
      <dd>{value ?? <Unknown />}</dd>
    </div>
  );
}

/** Keep evidence references complete and selectable for exact comparison. */
export function BindingFacts({ binding }: { binding: Binding }) {
  return (
    <dl className="pipeline-facts">
      <Fact
        name="仓 / 分支"
        value={
          <>
            <code>{binding.repo ?? "未知"}</code> <code>{binding.branch ?? "未知"}</code>
          </>
        }
      />
      <Fact name="Head SHA" value={binding.head_sha == null ? null : <code>{binding.head_sha}</code>} />
      <Fact name="Freeze seq" value={binding.freeze_seq} />
    </dl>
  );
}

export function TextList({
  items,
  empty = "无记录",
}: {
  items: string[] | null | undefined;
  empty?: string;
}) {
  if (items == null) return <Unknown />;
  if (items.length === 0) return <span className="muted">{empty}</span>;
  return (
    <ul className="pipeline-list">
      {items.map((item, index) => (
        <li key={index}>{item}</li>
      ))}
    </ul>
  );
}

export function EvidenceLink({ receipt, onOpen }: { receipt: Receipt; onOpen: (seq: number) => void }) {
  return (
    <button type="button" className="pipeline-evidence" onClick={() => onOpen(receipt.seq)}>
      <code>#{receipt.seq}</code> · {timestamp(receipt.ts)}
    </button>
  );
}

export function JsonFact({ value }: { value: unknown }) {
  if (value == null) return <Unknown />;
  if (typeof value === "string" || typeof value === "number") return <code>{value}</code>;
  return <pre className="pipeline-json">{JSON.stringify(value, null, 2)}</pre>;
}

export function Section({
  id,
  title,
  action,
  children,
}: {
  id: string;
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section
      id={`workflow-${id}`}
      className="pipeline-section"
      tabIndex={-1}
      aria-labelledby={`workflow-${id}-title`}
    >
      <header className="pipeline-section-heading">
        <span className="pipeline-marker" aria-hidden="true" />
        <h2 id={`workflow-${id}-title`}>{title}</h2>
        {action}
      </header>
      <div className="pipeline-section-body">{children}</div>
    </section>
  );
}

/** Display the gate verdict and its exact per-repository readiness evidence. */
export function StageEvidence({ stage, endpoint }: { stage?: Stage; endpoint?: string }) {
  if (!stage) return null;
  return (
    <InteractionDetails
      stateKey={`workflow:gate:${stage.id}`}
      id={`gate-${stage.id}`}
      className="pipeline-stage-evidence gate"
      open={stage.state === "fail" || stage.state === "insufficient"}
    >
      <summary>
        <GateStatus id={stage.id} state={stage.state} endpoint={endpoint} /> · {stage.missing.length} 项缺口 ·
        门禁详情
      </summary>
      <TextList items={stage.missing} empty="无缺口记录" />
      {stage.attachments.map((attachment, index) => (
        <div className="pipeline-round" key={index}>
          <BindingFacts binding={attachment} />
          <GateStatus id={stage.id} state={attachment.state} endpoint={endpoint} />
          <TextList items={attachment.missing} empty="无缺口记录" />
        </div>
      ))}
    </InteractionDetails>
  );
}
