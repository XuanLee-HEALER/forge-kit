import type { EventRecord } from "../base/types";

/** Index active freezes and explicit amendment transitions, independent of review watermarks. */
export function verificationFreezeWindows(events: readonly EventRecord[]) {
  const boundaries: { seq: number; active: number | null; lineage: number }[] = [];
  let active: number | null = null;
  let lineage = 0;
  let amended = false;
  for (const event of events) {
    if (event.event_type === "SPEC_AMENDED") {
      const payload = JSON.parse(event.payload_json);
      amended =
        !!(active || amended) &&
        ["requirement", "invariant", "tech_spec", "test_spec", "addendum"].includes(payload.scope) &&
        typeof payload.reason === "string" &&
        !!payload.reason.trim() &&
        Array.isArray(payload.stale_stages);
      if (!amended) lineage = 0;
      active = null;
    } else if (event.event_type === "SPEC_FROZEN") {
      if (!amended || !lineage) lineage = event.seq;
      active = event.seq;
      amended = false;
    } else continue;
    boundaries.push({ seq: event.seq, active, lineage });
  }
  const at = (before: number) => boundaries.findLast((event) => event.seq < before);
  return {
    activeAt: (before: number) => at(before)?.active ?? null,
    crosses(sourceSeq: number, targetSeq: number, targetFreeze: number | null) {
      const source = at(sourceSeq);
      const target = at(targetSeq);
      return (
        !!source?.lineage &&
        !!target?.active &&
        target.active === targetFreeze &&
        source.seq < target.active &&
        source.lineage === target.lineage
      );
    },
  };
}
