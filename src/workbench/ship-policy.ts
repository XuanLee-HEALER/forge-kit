import { sha256Hex } from "../shared/hash";
import { parseDocument } from "yaml";
import { readFileSync } from "../shared/read-observer";
import { join } from "node:path";

export interface ShipPolicy {
  enabled: boolean;
  max_endpoint: "fat" | "pr" | "prod";
  allow_prod: boolean;
  forbid_db_rw: boolean;
  max_files_changed: number;
  max_lines_changed: number;
  default_ttl_minutes: number;
  require_independent_review: boolean;
  require_ci_green_for_prod: boolean;
  forbidden_paths: string[];
}
export function shipGlob(input: unknown): string {
  if (typeof input !== "string") throw new Error("Expected a relative path glob");
  const glob = input.trim().replace(/^\.\//, "");
  if (
    !glob ||
    /[\\:\x00-\x1f\[\]{}]/.test(glob) ||
    glob.split("/").some((s) => !s || s === "." || s === "..")
  )
    throw new Error("Invalid relative path glob: " + input);
  return input.trim().startsWith("./") ? "./" + glob : glob;
}

/**
 * Validate the installed fast-track YAML and return normalized path rules with the SHA-256
 * of the source bytes. Missing, invalid or unsafe policy files throw.
 */
export function loadShipPolicy(root: string) {
  const bytes = readFileSync(join(root, ".workbench/ship-policy.yaml"));
  const parsed = parseDocument(bytes.toString("utf8"), { uniqueKeys: true });
  if (parsed.errors.length) throw parsed.errors[0];
  const doc = parsed.toJS() as {
    fast_track?: Record<string, unknown>;
  } | null;
  const policy = doc?.fast_track;
  if (!policy || typeof policy !== "object" || Object.keys(doc).length !== 1)
    throw new Error("Invalid fast_track policy");
  const bools = [
    "enabled",
    "allow_prod",
    "forbid_db_rw",
    "require_independent_review",
    "require_ci_green_for_prod",
  ];
  const limits = ["max_files_changed", "max_lines_changed", "default_ttl_minutes"];
  if ("max_steward_rounds" in policy) limits.push("max_steward_rounds"); // Previously required in installed policies.
  const keys = [...bools, ...limits, "max_endpoint", "forbidden_paths"];
  if (
    Object.keys(policy).some((k) => !keys.includes(k)) ||
    bools.some((k) => typeof policy[k] !== "boolean") ||
    limits.some(
      (k) => typeof policy[k] !== "number" || !Number.isSafeInteger(policy[k]) || Number(policy[k]) <= 0,
    ) ||
    !["fat", "pr", "prod"].includes(String(policy.max_endpoint)) ||
    !Array.isArray(policy.forbidden_paths)
  )
    throw new Error("Invalid or missing fast_track policy fields");
  if (policy.allow_prod && !policy.require_ci_green_for_prod)
    throw new Error("Production fast-track requires green CI");
  return {
    policy: { ...policy, forbidden_paths: policy.forbidden_paths.map(shipGlob) } as ShipPolicy,
    hash: sha256Hex(bytes),
  };
}
