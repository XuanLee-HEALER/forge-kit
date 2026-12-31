import { FileText, ListTree } from "../icons";
import { useInteractionPosition, useInteractionState } from "../interaction-state";
import { BindingLine, Empty, Section, State, timestamp } from "../components";
import type { ModuleProps } from "../registry/types";

/** Render task milestones from the shared detail snapshot, with exact event navigation. */
export function MilestoneTimeline({ task, openDig }: ModuleProps) {
  const filterFocus = useInteractionPosition<HTMLSelectElement>("workflow.milestone.filter", "focus");
  const [filter, setFilter] = useInteractionState("workflow:milestone:filter", "");
  if (!task) return null;
  const { milestones } = task;
  const types = new Set<string>();
  const evidenceKinds = new Set<string>();
  for (const item of milestones) {
    types.add(item.event_type);
    if (item.kind) evidenceKinds.add(item.kind);
  }
  const items = milestones.filter(
    (item) => !filter || item.event_type === filter || (item.kind && `evidence:${item.kind}` === filter),
  );
  return (
    <Section
      title="关键里程碑"
      label={
        <select
          className="control"
          ref={filterFocus}
          aria-label="里程碑类型"
          value={filter}
          onChange={(event) => setFilter(event.currentTarget.value)}
        >
          <option value="">全部类型</option>
          {[...types].sort().map((type) => (
            <option key={type}>{type}</option>
          ))}
          {evidenceKinds.size > 0 && (
            <optgroup label="EVIDENCE_CAPTURED">
              {[...evidenceKinds].sort().map((kind) => (
                <option key={kind} value={`evidence:${kind}`}>
                  {kind}
                </option>
              ))}
            </optgroup>
          )}
        </select>
      }
    >
      {items.length === 0 ? (
        <Empty>没有符合条件的里程碑。</Empty>
      ) : (
        <ol className="timeline-list">
          {items.map((item) => (
            <li key={item.seq}>
              <div className="timeline-meta">
                <time>{timestamp(item.ts)}</time>
                <code>#{item.seq}</code>
              </div>
              <div className="timeline-entry">
                <div>
                  <code>{item.event_type}</code> {item.kind && <code>{item.kind}</code>}{" "}
                  {item.status && <State state={item.status} />}
                </div>
                {item.summary && <p>{item.summary}</p>}
                {item.repo && <BindingLine repo={item.repo} branch={item.branch} sha={item.sha} />}
                <div className="timeline-actions">
                  <button
                    className="control"
                    type="button"
                    onClick={() => openDig({ kind: "event", seq: item.seq })}
                  >
                    <ListTree size={15} />
                    原始事件
                  </button>
                  {item.event_type.startsWith("SPEC_") && (
                    <button
                      className="control"
                      type="button"
                      onClick={() => openDig({ kind: "artifact", scope: "spec" })}
                    >
                      <FileText size={15} />
                      规格文件
                    </button>
                  )}
                </div>
              </div>
            </li>
          ))}
        </ol>
      )}
    </Section>
  );
}
