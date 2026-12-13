import { modulesFor } from "../../ui/src/registry";

const ids = new Set(["changed-files", "cost-analytics"]);
const declarations = (["changes", "cost"] as const)
  .flatMap((slot) => modulesFor(slot))
  .filter(({ id }) => ids.has(id))
  .map(({ id, slot, order, defaultOpen, lazy, topics }) => ({ id, slot, order, defaultOpen, lazy, topics }));
Object.assign(globalThis, { changeCostRegistry: declarations });
