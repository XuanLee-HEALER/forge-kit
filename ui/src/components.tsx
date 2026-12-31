import {
  AlertCircle,
  ArrowRight,
  Check,
  CircleHelp,
  Clock3,
  GitBranch,
  Layers3,
  LockKeyhole,
  RotateCw,
} from "./icons";
import type { ReactNode } from "react";
import type { Resource } from "./client";
import type { Stage, StageId, StageState } from "./contracts";

const stageLabels: Record<StageId, string> = {
  spec: "Grill / Spec",
  review: "Review",
  verify: "Verify",
  ship: "Ship",
};

export const stageNames = stageLabels;
export const stateNames: Record<StageState, string> = {
  unfrozen: "未冻结",
  in_progress: "进行中",
  pass: "通过",
  fail: "失败",
  insufficient: "证据不足",
  not_applicable: "不适用",
};
export const taskStatus = {
  OPEN: "进行中",
  HANDED_OFF: "已移交",
  CLOSED: "已关闭",
  CANCELLED: "已取消",
  ABANDONED: "已废弃",
};

export function State({ state, label }: { state: string; label?: string }) {
  const labels: Record<string, string> = {
    ...stateNames,
    ready: "就绪",
    pending: "待处理",
    blocked: "受阻",
    reused: "已继承",
    narrowed: "已缩减",
    unverifiable: "不可核验",
    unknown: "未知",
    healthy: "健康",
    warning: "有警告",
    unavailable: "不可用",
    ...taskStatus,
  };
  return (
    <span className="state" data-state={state}>
      <i />
      {label ?? labels[state] ?? state}
    </span>
  );
}

/** Label an exempt local delivery separately from other exemptions. */
export function GateStatus({
  id,
  state,
  endpoint,
}: {
  id: StageId;
  state: string;
  endpoint?: string | null;
}) {
  const label =
    id === "ship" && state === "not_applicable" && endpoint === "local" ? "不适用（本地交付）" : undefined;
  return <State state={state} label={label} />;
}

/** Format timestamps without replacing unknown values with the current time. */
export function timestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", { dateStyle: "short", timeStyle: "short" }).format(date);
}

export function Empty({ children }: { children: ReactNode }) {
  return (
    <div className="empty">
      <Layers3 size={21} aria-hidden="true" />
      <div>{children}</div>
    </div>
  );
}

export function ResourceView<T>({
  resource,
  retry,
  children,
}: {
  resource: Resource<T>;
  retry: () => void;
  children: (value: T) => ReactNode;
}) {
  if (resource.state === "loading")
    return (
      <div className="loading-note" role="status">
        <span className="loading loading-spinner loading-xs" />
        正在读取…
      </div>
    );
  if (resource.state === "failed")
    return (
      <ResourceFailure
        message={resource.error.message}
        retry={resource.error.retryable ? retry : undefined}
      />
    );
  return (
    <>
      {children(resource.value)}
      {resource.updateError && (
        <ResourceFailure
          message={`更新失败：${resource.updateError.message}`}
          retry={resource.updateError.retryable ? retry : undefined}
        />
      )}
    </>
  );
}

/** Announce a resource failure and expose its available retry action. */
export function ResourceFailure({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="failure" role="alert">
      <AlertCircle size={18} />
      <span>{message}</span>
      {retry && (
        <button className="control" type="button" onClick={retry}>
          <RotateCw size={14} />
          重试
        </button>
      )}
    </div>
  );
}

export function Section({
  title,
  label,
  actions,
  children,
}: {
  title: string;
  label?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="surface">
      <header className="section-heading">
        <h2>{title}</h2>
        {label}
        {actions}
      </header>
      {children}
    </section>
  );
}

/** Show the actual stage order and state on an accessible progress rail. */
export function StageRail({ stages }: { stages: Stage[] }) {
  const icons = {
    unfrozen: LockKeyhole,
    in_progress: Clock3,
    pass: Check,
    fail: AlertCircle,
    insufficient: CircleHelp,
    not_applicable: CircleHelp,
  };
  return (
    <ol className="steps stage-rail" aria-label="四阶段门禁进度">
      {stages.map((stage) => {
        const Icon = icons[stage.state] ?? CircleHelp;
        return (
          <li className="step" key={stage.id} data-state={stage.state}>
            <span className="step-icon">
              <Icon size={15} aria-hidden="true" />
            </span>
            <strong>{stageLabels[stage.id]}</strong>
            <small>{stateNames[stage.state] ?? stage.state}</small>
          </li>
        );
      })}
    </ol>
  );
}

export function GoIcon() {
  return <ArrowRight size={16} aria-hidden="true" />;
}

export function BindingLine({
  repo,
  branch,
  sha,
  freeze,
}: {
  repo: string;
  branch?: string | null;
  sha?: string | null;
  freeze?: number | null;
}) {
  return (
    <span className="binding mono">
      <GitBranch size={14} aria-hidden="true" />
      <span>{repo}</span>
      {branch && <span>{branch}</span>}
      <span title={sha ?? undefined}>{sha?.slice(0, 12) ?? "SHA 未知"}</span>
      {freeze != null && <span>冻结 #{freeze}</span>}
    </span>
  );
}

export function DataBlock({ value }: { value: unknown }) {
  return <pre className="data-block">{JSON.stringify(value, null, 2)}</pre>;
}
