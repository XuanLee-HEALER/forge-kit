import { useInteractionPosition } from "../../interaction-state";
import { CircleAlert, GitFork } from "../../icons";
import { Empty, Section } from "../../components";
import type { SessionList, SessionNode } from "../../contracts";

export const sessionListTopics = ["session.activity", "ledger.milestone", "instance.health"] as const;

const statuses: Record<SessionNode["status"], string> = {
  running: "进行中",
  completed: "已完成",
  aborted: "已中止",
  archived: "已归档",
  unknown: "未知",
};

const counts = new Intl.NumberFormat("zh-CN");
const dollars = new Intl.NumberFormat("zh-CN", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 6,
});
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });

/** Present the server's redacted diagnostics together with partial or empty results. */
export function SessionWarnings({ warnings }: { warnings: string[] }) {
  if (warnings.length === 0) return null;
  return (
    <ul className="session-warnings warning-note" aria-label="会话提示">
      {warnings.map((warning) => (
        <li key={warning}>
          <CircleAlert size={14} aria-hidden="true" />
          {warning}
        </li>
      ))}
    </ul>
  );
}

function count(value: number | null): string {
  return value === null ? "未知" : counts.format(value);
}

function duration(value: number | null): string {
  if (value === null) return "未知";
  if (value < 1_000) return `${counts.format(value)} ms`;
  const seconds = Math.floor(value / 1_000);
  if (seconds < 60) return `${(value / 1_000).toFixed(1)} 秒`;
  if (seconds < 3_600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3_600)} 小时 ${Math.floor(seconds / 60) % 60} 分`;
}

function SessionBranch({
  node,
  childNodes,
  total,
  unknownParent,
  selectedId,
  openSession,
}: {
  node: SessionNode;
  childNodes: ReadonlyMap<string, SessionNode[]>;
  total: number;
  unknownParent: boolean;
  selectedId?: string;
  openSession: (sessionId: string) => void;
}) {
  const focus = useInteractionPosition<HTMLButtonElement>(
    JSON.stringify(["sessions.card", node.session_id]),
    "focus",
  );
  const known = node.usage.total_tokens;
  const share = known === null || total === 0 ? null : known / total;
  const children = childNodes.get(node.session_id);
  return (
    <li className="session-node">
      <button
        ref={focus}
        className="session-card"
        type="button"
        aria-pressed={selectedId === node.session_id}
        onClick={() => openSession(node.session_id)}
      >
        <span className="session-line">
          <strong>{node.role ?? "角色未知"}</strong>
          <span className="state session-status" data-state={node.status}>
            <i />
            {statuses[node.status]}
          </span>
          {unknownParent && <span className="muted">层级未知</span>}
        </span>
        <code className="session-id" title={node.session_id}>
          {node.session_id}
        </code>
        <span className="session-metrics">
          <span>
            {node.model ?? "模型未知"} · {node.effort ?? "推理强度未知"}
          </span>
          <span>
            轮次 <b>{count(node.turns)}</b>
          </span>
          <span>
            工具 <b>{count(node.tool_calls)}</b>
          </span>
          <span>
            时长 <b>{duration(node.duration_ms)}</b>
          </span>
          {node.encrypted_count != null && (
            <span>
              加密 <b>{count(node.encrypted_count)}</b>
            </span>
          )}
          {node.transcript_available === false && <span className="warning-note">转录不可用</span>}
        </span>
        <span className="session-usage">
          <span>
            Token <b>{count(known)}</b>
          </span>
          <span>
            输入 <b>{count(node.usage.uncached_input_tokens)}</b>
          </span>
          <span>
            缓存 <b>{count(node.usage.cached_input_tokens)}</b>
          </span>
          <span>
            输出 <b>{count(node.usage.output_tokens)}</b>
          </span>
          {node.usage.cache_hit_rate !== null && (
            <span>
              缓存命中率 <b>{percent.format(node.usage.cache_hit_rate)}</b>
            </span>
          )}
          {node.estimated_cost_usd != null && (
            <span>
              费用 <b>{dollars.format(node.estimated_cost_usd)}</b>
            </span>
          )}
          {node.subtree && (
            <span>
              子树合计 <b>{count(node.subtree.usage.total_tokens)}</b> Token
              {node.subtree.estimated_cost_usd !== null && (
                <>
                  {" "}
                  · <b>{dollars.format(node.subtree.estimated_cost_usd)}</b>
                </>
              )}
            </span>
          )}
          {share !== null && (
            <span className="session-share">
              <progress max={1} value={share} aria-label="已知 Token 占比" />
              <span>{percent.format(share)}</span>
            </span>
          )}
        </span>
      </button>
      {children && (
        <ul className="session-branches">
          {children.map((child) => (
            <SessionBranch
              key={child.session_id}
              node={child}
              childNodes={childNodes}
              total={total}
              unknownParent={false}
              selectedId={selectedId}
              openSession={openSession}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function SessionForest({
  value,
  selectedId,
  openSession,
}: {
  value: SessionList;
  selectedId?: string;
  openSession: (id: string) => void;
}) {
  const ids = new Set(value.sessions.map((node) => node.session_id));
  const children = new Map<string, SessionNode[]>();
  const roots: SessionNode[] = [];
  let total = 0;
  let incomplete = false;
  for (const node of value.sessions) {
    if (node.usage.total_tokens === null) incomplete = true;
    else total += node.usage.total_tokens;
    const parent = node.parent_session_id;
    if (parent && ids.has(parent)) {
      const siblings = children.get(parent) ?? [];
      siblings.push(node);
      children.set(parent, siblings);
    } else {
      roots.push(node);
    }
  }

  return (
    <>
      <SessionWarnings warnings={value.warnings} />
      {value.sessions.length === 0 ? (
        <Empty>没有可用的会话。</Empty>
      ) : (
        <>
          {incomplete && (
            <p className="session-incomplete warning-note">部分 Token 统计未知，占比按已知用量计算。</p>
          )}
          <ul className="session-branches">
            {roots.map((node) => (
              <SessionBranch
                key={node.session_id}
                node={node}
                childNodes={children}
                total={total}
                unknownParent={node.parent_session_id !== null || value.source === "archive"}
                selectedId={selectedId}
                openSession={openSession}
              />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

/** Show the task's session hierarchy and mark the session visible in the inspector. */
export function AgentSessionTree({
  value,
  selectedId,
  openSession,
}: {
  value: SessionList;
  selectedId?: string;
  openSession: (id: string) => void;
}) {
  return (
    <Section title="会话树" label={<GitFork size={19} aria-hidden="true" />}>
      <SessionForest value={value} selectedId={selectedId} openSession={openSession} />
    </Section>
  );
}
