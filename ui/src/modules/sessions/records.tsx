import { InteractionDetails } from "../../interaction-state";
import { ChevronRight } from "../../icons";
import { Fragment } from "react";
import { timestamp } from "../../components";
import type { RawItem, StructuredItem } from "../../contracts";
import { MarkdownView } from "../../shared/markdown-view";

function display(value: unknown, pretty = false): string {
  if (value === undefined) return "无记录";
  return typeof value === "string" ? value : JSON.stringify(value, null, pretty ? 2 : undefined);
}

function excerpt(value: string): string {
  return value.length > 160 ? `${value.slice(0, 160)}…` : value;
}

function Truncated() {
  return <span className="transcript-flag warning-note">已截断</span>;
}

function ReasoningBadge({ count }: { count?: number }) {
  if (!count) return null;
  const description = `${count} 条加密记录`;
  return (
    <span className="transcript-flag reasoning-badge" title={description}>
      <span aria-hidden="true">{count === 1 ? "推理" : `推理 ×${count}`}</span>
      <span className="visually-hidden">推理，{description}</span>
    </span>
  );
}

function ToolCard({ item, sessionId }: { item: StructuredItem; sessionId: string }) {
  return (
    <InteractionDetails
      stateKey={`transcript.tool.${sessionId}.${item.line}`}
      className="transcript-record transcript-tool"
    >
      <summary>
        <ChevronRight size={15} aria-hidden="true" />
        <strong>{item.tool_name ?? "工具调用"}</strong>
        <ReasoningBadge count={item.reasoning_count} />
        {item.failed && <span className="transcript-flag failure-flag">失败</span>}
        {item.truncated && <Truncated />}
        <code className="transcript-excerpt">{excerpt(display(item.arguments))}</code>
        {item.ts && <time dateTime={item.ts}>{timestamp(item.ts)}</time>}
      </summary>
      <div className="transcript-details">
        <h4>参数</h4>
        <pre className="data-block">{display(item.arguments, true)}</pre>
        <h4>输出</h4>
        <pre className="data-block">{display(item.output, true)}</pre>
      </div>
    </InteractionDetails>
  );
}

function StructuredRecord({ item, sessionId }: { item: StructuredItem; sessionId: string }) {
  if (item.kind === "tool_call") return <ToolCard item={item} sessionId={sessionId} />;

  const name = { user_message: "用户", agent_message: "助手", lifecycle: "会话事件" }[item.kind];
  return (
    <article className="transcript-record" data-record-kind={item.kind}>
      <header>
        <strong>{name}</strong>
        {item.kind === "agent_message" && <ReasoningBadge count={item.reasoning_count} />}
        {item.failed && <span className="transcript-flag failure-flag">失败</span>}
        {item.truncated && <Truncated />}
        {item.ts && <time dateTime={item.ts}>{timestamp(item.ts)}</time>}
      </header>
      {item.text &&
        (item.kind === "agent_message" ? (
          <MarkdownView
            evidenceKey={JSON.stringify(["transcript", sessionId, item.line])}
            text={item.text}
            markdown={item.markdown}
          />
        ) : (
          <p className="transcript-text">{item.text}</p>
        ))}
    </article>
  );
}

/** Display redacted records in server order with a divider when the turn changes. */
export function StructuredRecords({
  items,
  sessionId = "",
}: {
  items: StructuredItem[];
  sessionId?: string;
}) {
  return (
    <div aria-label="结构化转录" className="transcript-records">
      {items.map((item, index) => (
        <Fragment key={item.line}>
          {(index === 0 || item.turn_index !== items[index - 1].turn_index) && (
            <p className="transcript-turn">
              {item.turn_index == null ? "轮次未知" : `第 ${item.turn_index} 轮`}
            </p>
          )}
          <StructuredRecord item={item} sessionId={sessionId} />
        </Fragment>
      ))}
    </div>
  );
}

/** Display bounded, redacted JSONL as individually expandable lines. */
export function RawRecords({ items, sessionId = "" }: { items: RawItem[]; sessionId?: string }) {
  return (
    <ol aria-label="Raw JSONL 转录" className="transcript-records raw-records mono">
      {items.map((item) => (
        <li key={item.line}>
          <InteractionDetails
            stateKey={`transcript.raw.${sessionId}.${item.line}`}
            className="transcript-record"
          >
            <summary>
              <ChevronRight size={15} aria-hidden="true" />
              <span>#{item.line}</span>
              <strong>{item.type}</strong>
              {item.truncated && <Truncated />}
              <code className="transcript-excerpt">{excerpt(display(item.payload))}</code>
              {item.ts && <time dateTime={item.ts}>{timestamp(item.ts)}</time>}
            </summary>
            <pre className="data-block">{JSON.stringify(item.payload, null, 2)}</pre>
          </InteractionDetails>
        </li>
      ))}
    </ol>
  );
}
