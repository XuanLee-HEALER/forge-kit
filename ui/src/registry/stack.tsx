import { ChevronDown } from "../icons";
import { taskApi, useResource } from "../client";
import { ResourceView } from "../components";
import type { TaskDetail } from "../contracts";
import { useInteractionState } from "../interaction-state";
import type { useLive } from "../realtime";
import { modulesFor } from "./index";
import { ModuleMount } from "./mount";
import type { ArtifactView, ModuleProps, Slot, UiModule } from "./types";

type StackProps = Omit<ModuleProps, "open" | "revision">;

/** Instantiate only the active slot and filter live notices by each module's configured topics. */
export function ModuleStack({
  slot,
  artifactView,
  globals = false,
  live,
  props,
}: {
  slot: Slot;
  artifactView?: ArtifactView;
  globals?: boolean;
  live: ReturnType<typeof useLive>;
  props: StackProps;
}) {
  const entries = modulesFor(slot, artifactView);
  if (globals) entries.push(...modulesFor("global"));
  if (entries.length === 0) return null;
  return (
    <div className="module-stack">
      {entries.map((entry) => (
        <SlotModule
          key={entry.id}
          entry={entry}
          live={live}
          props={{
            ...props,
            revision: live.revision(
              entry.topics,
              entry.slot === "cockpit" || entry.slot === "global" ? undefined : props.taskId,
            ),
          }}
        />
      ))}
    </div>
  );
}

function SlotModule({
  entry,
  props,
  live,
}: {
  entry: UiModule;
  props: Omit<ModuleProps, "open">;
  live: ReturnType<typeof useLive>;
}) {
  const [open, setOpen] = useInteractionState(`module:${entry.id}:open`, entry.defaultOpen);
  const evidenceSlot = entry.slot !== "cockpit" && entry.slot !== "overview" && entry.slot !== "global";
  const detailTaskId = evidenceSlot && entry.needsTaskDetail !== false && open ? props.taskId : undefined;
  const detail = useResource<TaskDetail>(
    detailTaskId ? taskApi(props.instanceId, detailTaskId) : null,
    live.revision(["ledger.milestone", "approval.changed", "instance.health"], props.taskId),
    live.taskCompletion,
  );
  const moduleProps = {
    ...props,
    open,
    task: detailTaskId && detail.resource.state === "ready" ? detail.resource.value : props.task,
  };
  const content = (
    <>
      {detailTaskId && <ResourceView {...detail}>{() => null}</ResourceView>}
      <ModuleMount entry={entry} props={moduleProps} />
    </>
  );
  if (entry.defaultOpen) return content;
  return (
    <section className="optional-module">
      <button className="control" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {entry.title}
        <ChevronDown size={15} />
      </button>
      {content}
    </section>
  );
}
