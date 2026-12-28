import { existsSync, readFileSync } from "../shared/read-observer";
import { join } from "node:path";

export const efforts = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const reviewRoles = ["business", "quality", "simplify", "comments"] as const;
export type ReviewRole = (typeof reviewRoles)[number];
// Model projection includes the delivery-only role; regular review policies use reviewRoles.
export const reviewModelRoles = [...reviewRoles, "security"] as const;
type ReviewModelRole = (typeof reviewModelRoles)[number];

export interface ModelPrice {
  input_per_1m: number;
  cached_input_per_1m: number;
  output_per_1m: number;
}

export interface ModelsConfig {
  tiers: Record<string, { model: string; effort: (typeof efforts)[number] }>;
  review: { roles: Record<ReviewModelRole | "performance", string> };
  pricing?: Record<string, ModelPrice>;
}
export function decodeModelsConfig(parsed: object, file: string): ModelsConfig {
  const tiers: ModelsConfig["tiers"] = {
    mechanical: { model: "gpt-6.1-terra", effort: "high" },
    standard: { model: "gpt-6.2-sol", effort: "medium" },
    deep: { model: "gpt-6.3-astra", effort: "high" },
  };
  for (const key of Object.keys(parsed))
    if (key !== "tiers" && key !== "review" && key !== "pricing")
      throw new Error(file + ": Unknown field " + key);
  const overrides = "tiers" in parsed ? parsed.tiers : {};
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides))
    throw new Error(file + ": tiers must be a mapping");
  // A v0.4 instance may override one tier and inherit every other default.
  for (const [name, tier] of Object.entries(overrides)) {
    const field = "tiers." + name;
    if (!/^[a-z][a-z0-9_-]*$/.test(name) || name in Object.prototype)
      throw new Error(file + ": Invalid " + field);
    if (!tier || typeof tier !== "object" || Array.isArray(tier))
      throw new Error(file + ": " + field + " must be a mapping");
    for (const key of Object.keys(tier))
      if (key !== "model" && key !== "effort") throw new Error(file + ": Unknown field " + field + "." + key);
    const { model, effort } = tier as Record<string, unknown>;
    if (typeof model !== "string" || !model.trim()) throw new Error(file + ": Invalid " + field + ".model");
    if (!efforts.some((e) => e === effort)) throw new Error(file + ": Invalid " + field + ".effort");
    tiers[name] = { model, effort: effort as (typeof efforts)[number] };
  }
  const mapping: ModelsConfig["review"]["roles"] = {
    business: "deep",
    quality: "deep",
    simplify: "standard",
    comments: "mechanical",
    security: "deep",
    performance: "deep",
  };
  if ("review" in parsed) {
    const review = parsed.review;
    if (
      !review ||
      typeof review !== "object" ||
      Array.isArray(review) ||
      Object.keys(review).some((k) => k !== "roles")
    )
      throw new Error(file + ": Invalid review mapping");
    if ("roles" in review) {
      if (!review.roles || typeof review.roles !== "object" || Array.isArray(review.roles))
        throw new Error(file + ": Invalid review.roles");
      for (const [role, tier] of Object.entries(review.roles)) {
        if (
          !reviewModelRoles.some((r) => r === role) ||
          typeof tier !== "string" ||
          !Object.hasOwn(tiers, tier)
        )
          throw new Error(file + ": Invalid review.roles." + role);
        mapping[role as ReviewModelRole] = tier;
      }
    }
  }
  const result: ModelsConfig = { tiers, review: { roles: mapping } };
  if (Object.hasOwn(parsed, "pricing")) {
    const pricing = (parsed as { pricing: unknown }).pricing;
    if (!pricing || typeof pricing !== "object" || Array.isArray(pricing))
      throw new Error(file + ": pricing must be a mapping");
    const prices: Record<string, ModelPrice> = Object.create(null);
    const fields = ["input_per_1m", "cached_input_per_1m", "output_per_1m"] as const;
    for (const [name, entry] of Object.entries(pricing)) {
      if (
        !name.trim() ||
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        Object.keys(entry).length !== fields.length ||
        fields.some(
          (field) =>
            !Object.hasOwn(entry, field) ||
            typeof entry[field] !== "number" ||
            !Number.isFinite(entry[field]) ||
            entry[field] < 0,
        )
      )
        throw new Error(file + ": invalid model price");
      prices[name] = Object.fromEntries(
        fields.map((field) => [field, entry[field]]),
      ) as unknown as ModelPrice;
    }
    result.pricing = prices;
  }
  return result;
}

export function reviewRoleModel(models: ModelsConfig, role: ReviewModelRole) {
  return models.tiers[models.review.roles[role]];
}

export function loadModelsConfig(root: string): ModelsConfig {
  const file = process.env.FORGE_MODELS_TOML || join(root, ".workbench", "models.toml");
  const parsed = existsSync(file) ? Bun.TOML.parse(readFileSync(file, "utf8")) : { tiers: {} };
  return decodeModelsConfig(parsed, file);
}
