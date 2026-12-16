import type { resolveInstance } from "../../workbench/instance";

/** Resolve delivery stages in configured order, marking the built-in ship observation. */
export function deliveryStages(cfg: ReturnType<typeof resolveInstance>) {
  return cfg.delivery.value.stages.map((id) => ({
    id,
    // At the PR endpoint, the ship slot records the hosted merge observation.
    // An instance program cannot replace that operation or gain a PR-grade write grant.
    core: id === "ship" && (cfg.delivery.value.endpoint === "pr" || cfg.stages.get(id)?.source === "core"),
  }));
}

/** Return instance-defined deployment stage IDs for the selected endpoint. */
export function deploymentStages(config: ReturnType<typeof resolveInstance> | undefined, endpoint: string) {
  if (config?.delivery.value.endpoint !== endpoint) return [];
  return deliveryStages(config)
    .filter((stage) => !stage.core)
    .map((stage) => stage.id);
}
