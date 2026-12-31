import { InteractionRegion, useInteractionPosition } from "../interaction-state";
import type { ReactNode } from "react";
import { redactArchivedUiValue } from "../../../src/instance-registry/response-redaction";
import { timestamp } from "../components";
import type { Freshness, Health, Nodes } from "./types";

export function numberText(value: number | null | undefined) {
  return value == null ? "未知" : value.toLocaleString("en-US");
}

export function bytesText(value: number | null | undefined) {
  if (value == null) return "未知";
  const unit = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0;
  let amount = value;
  while (amount >= 1024 && i < unit.length - 1) {
    amount /= 1024;
    i++;
  }
  return `${amount.toLocaleString("en-US", { maximumFractionDigits: 1 })} ${unit[i]}`;
}

const tones: Record<string, string> = {
  healthy: "pass",
  pass: "pass",
  CHECKPOINTED: "pass",
  ready: "pass",
  stale: "warn",
  refreshing: "warn",
  warning: "warn",
  insufficient: "warn",
  unfrozen: "warn",
  warn: "warn",
  fail: "fail",
  error: "fail",
  blocked: "fail",
  BLOCKED: "fail",
  unavailable: "fail",
  OPEN: "active",
  ACTIVE: "active",
  in_progress: "active",
};

export function Signal({ value, tone }: { value: string | null | undefined; tone?: string }) {
  return (
    <span className="telemetry-signal" data-tone={tone ?? tones[value ?? ""] ?? "neutral"}>
      <i />
      {value ?? "未知"}
    </span>
  );
}

const nodeKeys = ["spec", "phase", "review", "verify", "ship"] as const;

/** Render the server's five distinct gate values without calculating an overall state. */
export function TaskNodes({ nodes }: { nodes: Nodes | null }) {
  return (
    <div className="telemetry-nodes">
      {nodeKeys.map((key) => (
        <div key={key} className="telemetry-node">
          <span className="telemetry-subtle">{key[0].toUpperCase() + key.slice(1)}</span>
          <Signal value={nodes?.[key]} />
        </div>
      ))}
    </div>
  );
}

export function FreshnessNote({ freshness }: { freshness: Freshness }) {
  return (
    <span className="telemetry-freshness">
      {freshness.refreshing ? (
        <Signal value="refreshing" />
      ) : freshness.stale ? (
        <Signal value="stale" />
      ) : null}
      {freshness.refreshed_at ? `刷新于 ${timestamp(freshness.refreshed_at)}` : "尚未完成刷新"}
    </span>
  );
}

/** Mask local absolute paths in display text while retaining workbench-relative diagnostic context. */
export function diagnosticText(root: string, message: string) {
  const relative =
    root.length > 1
      ? message.replaceAll(root + "/", "[workbench] ").replaceAll(root, "[workbench]")
      : message;
  return redactArchivedUiValue(root, relative);
}

export function HealthSummary({ health, root }: { health: Health; root: string }) {
  return (
    <div className="telemetry-health">
      <Signal value={health.status} />
      <span>
        异常 <b className="telemetry-mono">{numberText(health.issue_count)}</b>
      </span>
      <span>
        Hooks{" "}
        <b className="telemetry-mono">
          {numberText(health.hooks_trusted)} / {numberText(health.hooks_total)}
        </b>
      </span>
      <span>
        Runs{" "}
        <b
          className="telemetry-mono"
          title={health.runs_bytes == null ? undefined : `${health.runs_bytes} B`}
        >
          {bytesText(health.runs_bytes)}
        </b>
      </span>
      {health.top_issue && (
        <span className="telemetry-issue" data-tone={tones[health.top_issue.level] ?? "neutral"}>
          <strong>{health.top_issue.check}</strong> {diagnosticText(root, health.top_issue.message)}
        </span>
      )}
    </div>
  );
}

export function TableFrame({ children, stateKey }: { children: ReactNode; stateKey: string }) {
  return (
    <InteractionRegion stateKey={stateKey} className="telemetry-table-frame">
      {children}
    </InteractionRegion>
  );
}

export function Placeholder({ children }: { children: ReactNode }) {
  return <p className="telemetry-placeholder">{children}</p>;
}

export function Disclosure({
  open,
  onToggle,
  label,
  panel,
  summary,
  children,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  panel?: string;
  summary?: ReactNode;
  children: ReactNode;
}) {
  const focus = useInteractionPosition<HTMLButtonElement>(`workspace.disclosure.${panel ?? label}`, "focus");
  return (
    <section className="telemetry-panel">
      <div className="telemetry-disclosure-header">
        <button
          className="telemetry-disclosure"
          ref={focus}
          data-panel={panel}
          type="button"
          aria-expanded={open}
          onClick={onToggle}
        >
          <span aria-hidden="true" className="telemetry-chevron">
            {open ? "⌄" : "›"}
          </span>
          {label}
        </button>
        {summary}
      </div>
      {open && <div className="telemetry-panel-body">{children}</div>}
    </section>
  );
}
