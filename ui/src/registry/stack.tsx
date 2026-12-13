import { ChevronDown } from "lucide-preact";
import { useState } from "preact/hooks";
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
  return (
    <div class="module-stack">
      {entries.map((entry) => (
        <SlotModule
          key={entry.id}
          entry={entry}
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

function SlotModule({ entry, props }: { entry: UiModule; props: Omit<ModuleProps, "open"> }) {
  const [open, setOpen] = useState(entry.defaultOpen);
  if (entry.defaultOpen) return <ModuleMount entry={entry} props={{ ...props, open }} />;
  return (
    <section class="optional-module">
      <button class="control" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {entry.title}
        <ChevronDown size={15} />
      </button>
      <ModuleMount entry={entry} props={{ ...props, open }} />
    </section>
  );
}
