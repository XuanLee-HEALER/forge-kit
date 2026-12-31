import { type Blueprint, blueprintHealth, lightBlueprint } from "../projections/blueprint";

export type Freshness = {
  stale: boolean;
  refreshing: boolean;
  refreshed_at: string | null;
};
export type Dto = Record<string, unknown>;
export type Snapshot = Dto & { freshness: Freshness };
export type Composition = {
  value: Dto;
  refreshed: number;
  task: Dto;
  blueprint: Dto;
  bytes: number;
};

/** Ignore the legacy doctor's sample timestamp only for semantic change detection. */
export function semanticJson(resource: string, value: Dto): string {
  if (resource === "overview" && value.doctor && typeof value.doctor === "object") {
    const { checked_at: _, ...doctor } = value.doctor as Dto;
    return JSON.stringify({ ...value, doctor });
  }
  return JSON.stringify(value);
}

/** Compose only independently validated task and diagnostic values. */
export function combine(resource: string, task: Dto, diagnostic: Dto, previous?: Composition): Composition {
  const blueprint = diagnostic as unknown as Blueprint;
  const value = {
    ...task,
    health: blueprintHealth(blueprint),
    ...(resource === "workspace" ? { blueprint: lightBlueprint(blueprint) } : {}),
  };
  return {
    value,
    refreshed: Math.max(Date.now(), (previous?.refreshed ?? 0) + 1),
    task,
    blueprint: diagnostic,
    bytes: Buffer.byteLength(JSON.stringify(value)) + Buffer.byteLength(JSON.stringify(diagnostic)),
  };
}
