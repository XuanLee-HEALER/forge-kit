import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import * as icons from "../../ui/src/icons";
import baseline from "../fixtures/observatory-icons-v0121.json";
import { SpecRunViewer } from "../../ui/src/modules/task-dig";
import { modulesFor } from "../../ui/src/registry";
import type { DigTarget } from "../../ui/src/registry/types";
import { fileAncestors, sortFileNodes } from "../../ui/src/shared/file-tree";
import { MarkdownView } from "../../ui/src/shared/markdown-view";
import { primaryTask } from "./browser-content";

/** Exercise the registry's module target contract against the same HTTP fixture as the whole page. */
function ComponentFixture({ preview }: { preview: { text: string; markdown?: unknown } }) {
  const [target, openDig] = useState<DigTarget>();
  return (
    <>
      <button
        type="button"
        onClick={() => openDig({ kind: "artifact", scope: "run", path: "alpha/middle/shared.txt" })}
      >
        Reveal fixture target
      </button>
      <button
        type="button"
        onClick={() => openDig({ kind: "artifact", scope: "spec", path: "alpha/middle/missing.txt" })}
      >
        Reveal missing fixture target
      </button>
      <SpecRunViewer
        instanceId="alpha"
        taskId={primaryTask}
        open={true}
        openDig={openDig}
        revision={0}
        target={target}
      />
      <section aria-label="Fixture markdown">
        <MarkdownView text={preview.text} markdown={preview.markdown} />
      </section>
    </>
  );
}

const nodes = [
  { kind: "file", name: "z.txt", path: "z.txt" },
  { kind: "directory", name: "zeta", path: "zeta" },
  { kind: "file", name: "a.txt", path: "a.txt" },
  { kind: "directory", name: "alpha", path: "alpha" },
] as const;
const contracts = {
  sorted: sortFileNodes(nodes).map(({ path }) => path),
  specAncestors: fileAncestors({ scope: "spec", path: "alpha/middle/shared.txt" }),
  runAncestors: fileAncestors({ scope: "run", path: "alpha/middle/shared.txt" }),
  registry: (["overview", "sessions", "artifacts"] as const).flatMap((slot) => {
    const entries =
      slot === "artifacts" ? [...modulesFor(slot, "files"), ...modulesFor(slot, "events")] : modulesFor(slot);
    return entries.map(({ id, slot, order, defaultOpen, lazy, topics }) => ({
      id,
      slot,
      order,
      defaultOpen,
      lazy,
      topics,
    }));
  }),
};
Object.assign(globalThis, { browserComponentContracts: contracts });
const preview = Reflect.get(globalThis, "markdownComponentFixture") as { text: string; markdown?: unknown };
const root = createRoot(document.querySelector("#components")!);
flushSync(() => root.render(<ComponentFixture preview={preview} />));
Object.assign(globalThis, {
  renderIconFixture() {
    // Render only when the icon contract test asks for it, outside the visual fixtures.
    const host = document.body.appendChild(document.createElement("div"));
    const iconRoot = createRoot(host);
    flushSync(() =>
      iconRoot.render(
        Object.keys(baseline.svgHashes).map((name) => (
          <section data-fixture-icon={name}>
            {baseline.props.map(({ class: legacyClass, ...props }) =>
              createElement(icons[name as keyof typeof icons], {
                ...props,
                className: props.className ?? legacyClass,
              }),
            )}
          </section>
        )),
      ),
    );
  },
});
