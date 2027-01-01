import { InteractionRegion } from "../interaction-state";
import { InteractionDetails, useInteractionState } from "../interaction-state";
import { ArrowLeft, ArrowRight, Database, Gauge, ReceiptText, ScanLine } from "../icons";
import { instanceApi, instanceHref, taskApi, taskHref, useResource } from "../client";
import { Empty, ResourceView, Section, State, timestamp } from "../components";
import type { CostReport, CostRollup, CostUsage, InstanceCost, Rework, TaskCost } from "../contracts";
import type { ModuleProps } from "../registry/types";
import { ObservationWarnings } from "./observation-warnings";

const countFormat = new Intl.NumberFormat("zh-CN");
const percentFormat = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 2 });
const moneyFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 4,
});
const formatCount = (count: number | null | undefined) => (count == null ? "—" : countFormat.format(count));
const formatPercent = (rate: number | null | undefined) => (rate == null ? "—" : percentFormat.format(rate));
const formatCost = (amount: number | null | undefined) =>
  amount == null ? "—" : amount > 0 && amount < 0.0001 ? "< $0.0001" : moneyFormat.format(amount);

const windowChoices = [
  [7, "7 天"],
  [30, "30 天"],
  [90, "90 天"],
  ["all", "全部"],
] as const;

const usageDetails = {
  input_tokens: "输入",
  cached_input_tokens: "缓存输入",
  uncached_input_tokens: "未缓存输入",
  cache_write_input_tokens: "缓存写入",
  output_tokens: "输出",
  reasoning_output_tokens: "推理输出",
} as const;

const reworkNames: Record<keyof Rework, string> = {
  review_records: "评审记录数",
  review_rounds: "评审轮数",
  review_blocked: "评审受阻",
  review_incomplete: "评审未完成",
  verify_failures: "验证失败",
  test_failures: "测试失败",
  lint_failures: "Lint 失败",
  build_failures: "构建失败",
  spec_amendments: "规格修订",
};

const coverageNames = {
  missing_summaries: "缺少摘要",
  damaged_summaries: "摘要损坏或不可读",
  partial_summaries: "部分归档",
  unknown_creation_time: "创建时间未知",
  no_rollout_summaries: "无会话记录",
} satisfies Partial<Record<keyof CostReport["coverage"], string>>;

function CostMetrics({ report }: { report: CostReport }) {
  const { coverage, usage, estimated_cost } = report;
  return (
    <div className="cost-metrics">
      <div className="cost-metric">
        <span>
          <Database size={16} aria-hidden="true" />总 Token
        </span>
        <strong className="mono">{formatCount(usage?.total_tokens)}</strong>
      </div>
      <div className="cost-metric">
        <span>
          <Gauge size={16} aria-hidden="true" />
          缓存命中率
        </span>
        <strong className="mono">{formatPercent(usage?.cache_hit_rate)}</strong>
      </div>
      <div className="cost-metric">
        <span>
          <ReceiptText size={16} aria-hidden="true" />
          估算费用 <small>USD</small>
        </span>
        <strong className="mono">{formatCost(estimated_cost)}</strong>
        {estimated_cost == null && <small>完整估价不可用</small>}
      </div>
      <div className="cost-metric">
        <span>
          <ScanLine size={16} aria-hidden="true" />
          摘要覆盖
        </span>
        <strong className="mono">
          {formatCount(coverage?.readable_summaries)} <small>/ {formatCount(coverage?.matched_tasks)}</small>
        </strong>
        <small>可读摘要 / 匹配任务</small>
      </div>
    </div>
  );
}

function CostCoverage({ report }: { report: CostReport }) {
  const counters = Object.entries(coverageNames)
    .map(([key, label]) => ({ label, count: report.coverage?.[key as keyof typeof coverageNames] }))
    .filter(({ count }) => count != null && count > 0);
  return (
    <>
      {counters.length > 0 && (
        <ul className="cost-coverage" aria-label="摘要覆盖情况">
          {counters.map(({ label, count }) => (
            <li key={label}>
              <span>{label}</span> <strong className="mono">{formatCount(count)}</strong>
            </li>
          ))}
        </ul>
      )}
      <ObservationWarnings warnings={report.warnings ?? []} />
    </>
  );
}

function UsageDetails({ usage }: { usage?: CostUsage | null }) {
  return (
    <dl className="cost-usage" aria-label="Token 明细">
      {Object.entries(usageDetails).map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd className="mono">{formatCount(usage?.[key as keyof typeof usageDetails])}</dd>
        </div>
      ))}
    </dl>
  );
}

function Share({ count, total }: { count: number | null; total?: number | null }) {
  const fraction = count != null && total != null && total > 0 ? count / total : null;
  return (
    <div className="cost-share mono">
      {fraction != null && <progress aria-label="Token 占比" value={Math.min(fraction, 1)} max={1} />}
      <span>{formatPercent(fraction)}</span>
    </div>
  );
}

/** Display measured buckets and draw a share only if both counts are available. */
function CostBuckets({
  title,
  buckets,
  total,
}: {
  title: string;
  buckets?: Record<string, CostUsage | null> | null;
  total?: number | null;
}) {
  const rows = Object.entries(buckets ?? {});
  return (
    <Section title={title}>
      {rows.length ? (
        <InteractionRegion
          stateKey={JSON.stringify(["cost.buckets", title])}
          className="table-scroll"
          role="region"
          aria-label={title}
          tabIndex={0}
        >
          <table className="table data-table cost-table" aria-label={title}>
            <thead>
              <tr>
                <th scope="col">分组</th>
                <th scope="col">总 Token</th>
                <th scope="col">输入</th>
                <th scope="col">缓存输入</th>
                <th scope="col">输出</th>
                <th scope="col">占比</th>
              </tr>
            </thead>
            <tbody className="mono">
              {rows.map(([name, row]) => (
                <tr key={name}>
                  <th scope="row">{name || "未知"}</th>
                  <td>{formatCount(row?.total_tokens)}</td>
                  <td>{formatCount(row?.input_tokens)}</td>
                  <td>{formatCount(row?.cached_input_tokens)}</td>
                  <td>{formatCount(row?.output_tokens)}</td>
                  <td>
                    <Share count={row?.total_tokens ?? null} total={total} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </InteractionRegion>
      ) : (
        <Empty>没有可用的拆分数据。</Empty>
      )}
    </Section>
  );
}

function CostBreakdown({ report }: { report: CostReport }) {
  const total = report.usage?.total_tokens;
  return (
    <>
      <CostBuckets title="按角色" buckets={report.by_role} total={total} />
      <CostBuckets title="按阶段" buckets={report.by_stage} total={total} />
      <CostBuckets title="按模型" buckets={report.by_model} total={total} />
    </>
  );
}

function ReworkDetails({ rework }: { rework?: Rework | null }) {
  return (
    <dl className="cost-usage" aria-label="返工明细">
      {Object.entries(reworkNames).map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd className="mono">{formatCount(rework?.[key as keyof Rework])}</dd>
        </div>
      ))}
    </dl>
  );
}

function ReworkRank({ instanceId, rows }: { instanceId: string; rows: InstanceCost["rework_top"] }) {
  return (
    <Section title="返工排行">
      {rows.length ? (
        <ol className="rework-rank">
          {rows.map(({ task_id, score }, index) => (
            <li key={`${task_id}:${index}`}>
              <a href={taskHref(instanceId, task_id)}>
                <span className="rework-rank-number mono">{index + 1}</span>
                <code>{task_id}</code>
                <span className="rework-rank-score">
                  <strong className="mono">{formatCount(score)}</strong> 次
                </span>
                <ArrowRight size={16} aria-hidden="true" />
              </a>
            </li>
          ))}
        </ol>
      ) : (
        <Empty>没有可用的返工记录。</Empty>
      )}
    </Section>
  );
}

/** Query the selected window once and replace all instance analytics together. */
export function InstanceCostPage({ instanceId, revision }: { instanceId: string; revision: number }) {
  const [days, setDays] = useInteractionState<InstanceCost["days"]>("cost.days", 30);
  const request = useResource<InstanceCost>(`${instanceApi(instanceId)}/cost?days=${days}`, revision);
  return (
    <div className="cost-page">
      <header className="cost-header">
        <div>
          <a className="back-link" href={instanceHref(instanceId)}>
            <ArrowLeft size={16} aria-hidden="true" />
            工作台总览
          </a>
          <h1>成本与返工</h1>
        </div>
        <div className="cost-windows" role="group" aria-label="成本时间范围">
          {windowChoices.map(([value, label]) => (
            <button
              className="control"
              type="button"
              key={value}
              aria-pressed={days === value}
              onClick={() => setDays(value)}
            >
              {label}
            </button>
          ))}
        </div>
      </header>
      <ResourceView {...request}>
        {(report) => (
          <div className="cost-sections">
            {report.since_at && (
              <p className="cost-since muted">按任务创建时间，自 {timestamp(report.since_at)} 起</p>
            )}
            <CostMetrics report={report} />
            <CostCoverage report={report} />
            <Section title="Token 明细">
              <UsageDetails usage={report.usage} />
            </Section>
            <CostBreakdown report={report} />
            <ReworkRank instanceId={instanceId} rows={report.rework_top} />
          </div>
        )}
      </ResourceView>
    </div>
  );
}

/** Closed results need a disposition. Active scopes only describe work in progress. */
function disposition(child: CostRollup["children"][number]) {
  const { absorbed, discarded, pending, pending_close } = child.absorption_status;
  return (
    [
      absorbed.length > 0 && "已吸收 " + absorbed.join("、"),
      discarded.length > 0 && "已丢弃 " + discarded.join("、"),
      pending.length > 0 && (child.status === "CLOSED" ? "待吸收 " : "进行中 ") + pending.join("、"),
      pending_close && "无仓待处置",
    ]
      .filter(Boolean)
      .join(" · ") || "—"
  );
}

/** Show partial measurements explicitly. Row totals may overlap and must never be summed here. */
function FamilyCost({ instanceId, rollup }: { instanceId: string; rollup: CostRollup }) {
  const { total, parent, children, warnings } = rollup;
  const rows = [parent, ...children];
  const incomplete = total.billing_usage_incomplete || rows.some((row) => row.audit_status !== "complete");
  const metrics = [
    ["总 Token", total.usage?.total_tokens == null ? "未知" : formatCount(total.usage.total_tokens)],
    ["缓存命中率", total.usage?.cache_hit_rate == null ? "未知" : formatPercent(total.usage.cache_hit_rate)],
    ["估算费用 USD", total.estimated_cost_usd == null ? "未知" : formatCost(total.estimated_cost_usd)],
    ["子任务审计覆盖", formatCount(total.covered_child_count) + " / " + formatCount(total.child_count)],
  ];
  return (
    <Section title="总成本 Rollup（父 + 全部子任务）">
      <div className="cost-sections">
        <div className="cost-metrics">
          {metrics.map(([label, value]) => (
            <div className="cost-metric" key={label}>
              <span>{label}</span>
              <strong className="mono">{value}</strong>
            </div>
          ))}
        </div>
        {incomplete && <p className="warning-note">审计或计费用量不完整，合计仅反映可核对的数据。</p>}
        <ObservationWarnings warnings={warnings} />
        <InteractionRegion
          stateKey={"cost.family"}
          className="table-scroll"
          role="region"
          aria-label="父子任务成本明细"
          tabIndex={0}
        >
          <table className="table data-table" aria-label="父子任务成本明细">
            <caption>各行按任务自身列示，共享会话在合计时去重。</caption>
            <thead>
              <tr>
                {["任务", "状态", "处置", "审计", "Token", "USD"].map((title) => (
                  <th key={title} scope="col">
                    {title}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, index) => (
                <tr key={row.task_id}>
                  <td>
                    <a href={taskHref(instanceId, row.task_id)}>
                      <span>{index === 0 ? "父任务自身" : "子任务"}</span>
                      <code>{row.task_id}</code>
                    </a>
                  </td>
                  <td>
                    <State state={row.status} />
                  </td>
                  <td>{index === 0 ? "—" : disposition(children[index - 1])}</td>
                  <td>
                    {row.audit_status === "no_rollout" ? "partial · 无会话记录" : row.audit_status}
                    {row.warnings && row.warnings.length > 0 && (
                      <InteractionDetails stateKey={`cost.warnings.${row.task_id}`}>
                        <summary>审计提示</summary>
                        <ObservationWarnings warnings={row.warnings} />
                      </InteractionDetails>
                    )}
                  </td>
                  <td className="mono">
                    {row.usage?.total_tokens == null ? "未知" : formatCount(row.usage.total_tokens)}
                  </td>
                  <td className="mono">
                    {row.estimated_cost_usd == null ? "未知" : formatCost(row.estimated_cost_usd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </InteractionRegion>
        <h3>合计返工</h3>
        {total.rework ? <ReworkDetails rework={total.rework} /> : <Empty>返工数据未知</Empty>}
      </div>
    </Section>
  );
}

/** Load single-task cost only while its workspace is active. */
export function CostDrawer({ instanceId, taskId, open, revision }: ModuleProps) {
  const request = useResource<TaskCost>(
    open && taskId ? `${taskApi(instanceId, taskId)}/cost` : null,
    revision,
  );
  if (!open) return null;
  return (
    <ResourceView {...request}>
      {(report) => (
        <div className="cost-sections cost-drawer">
          {report.rollup && report.rollup.children.length > 0 && (
            <>
              <FamilyCost instanceId={instanceId} rollup={report.rollup} />
              <h2>父任务自身</h2>
            </>
          )}
          <CostMetrics report={report} />
          <CostCoverage report={report} />
          {report.shared_session && <p className="warning-note">此任务与其他任务共享会话。</p>}
          {report.overlapping_tasks && report.overlapping_tasks.length > 0 && (
            <div className="cost-overlap warning-note">
              <strong>重叠任务</strong>
              <ul>
                {report.overlapping_tasks.map((task, index) => (
                  <li key={index}>
                    <a href={taskHref(instanceId, task)}>
                      <code>{task}</code>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Section title="Token 明细">
            <UsageDetails usage={report.usage} />
          </Section>
          <CostBreakdown report={report} />
          <Section title="返工明细">
            {report.rework == null && <Empty>没有可用的返工记录。</Empty>}
            <ReworkDetails rework={report.rework} />
          </Section>
        </div>
      )}
    </ResourceView>
  );
}
