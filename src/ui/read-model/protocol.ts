import type { Anchor } from "./anchors";
import type { Dto } from "./snapshot";
import { InputDrift } from "../projections/ledger-reader";
import { isAbsolute, normalize } from "node:path";
import type { Instance } from "../../instance-registry/registry";
import { validTaskId } from "../http/artifacts";
import { UiError, type ErrorScope } from "../http/http-error";

export const projectionResources = [
  "home",
  "home-light",
  "workspace",
  "blueprint",
  "archived",
  "workflow",
  "overview",
  "task",
  "instance",
] as const;
export const directResources = [
  "cost",
  "changes",
  "diff",
  "artifact",
  "artifact-media",
  "artifacts",
  "events",
  "verify-chain",
  "sessions",
  "transcript",
  "notices",
  "session-activities",
] as const;
export type ProjectionResource = (typeof projectionResources)[number];
export type DirectResource = (typeof directResources)[number];
export type Resource = ProjectionResource | DirectResource | "probe" | "registry" | "release-probe";
export type Params = Record<string, unknown>;
export type Job = {
  id: number;
  generation: number;
  resource: Resource;
  key: string;
  binding: string;
  instance?: Instance;
  params: Params;
};
type Failure = {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
  scope?: ErrorScope;
  drift?: true;
};
export type Reply =
  | { id: number; generation: number; resource: Resource; ok: true; value: unknown }
  | { id: number; generation: number; resource: Resource; ok: false; failure: Failure };

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function path(value: unknown): value is string {
  return (
    typeof value === "string" && isAbsolute(value) && normalize(value) === value && !value.includes("\0")
  );
}

export function validInstance(value: unknown): value is Instance {
  return (
    record(value) &&
    typeof value.id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id) &&
    path(value.root) &&
    typeof value.name === "string" &&
    typeof value.registered_at === "string" &&
    typeof value.last_seen_at === "string"
  );
}

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parameters(resource: Resource, params: Params): boolean {
  if (resource === "registry") return Object.keys(params).length === 1 && path(params.path);
  if (resource === "release-probe")
    return (
      Object.keys(params).length === 1 &&
      typeof params.instanceId === "string" &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(params.instanceId)
    );
  if (resource === "probe")
    return (
      Object.keys(params).every((key) => key === "taskId") &&
      (params.taskId === undefined || (typeof params.taskId === "string" && validTaskId(params.taskId)))
    );
  if (resource === "notices")
    return (
      Object.keys(params).every((key) => ["baseline", "batchLimit"].includes(key)) &&
      (params.baseline === undefined || params.baseline === null || record(params.baseline)) &&
      (params.batchLimit === undefined || sequence(params.batchLimit))
    );
  if (params.taskId !== undefined && (typeof params.taskId !== "string" || !validTaskId(params.taskId)))
    return false;
  if (resource === "archived")
    return (
      Object.keys(params).every((key) => ["limit", "cursor", "status", "q", "version"].includes(key)) &&
      (params.limit === undefined || (sequence(params.limit) && params.limit > 0 && params.limit <= 100)) &&
      (params.cursor === undefined || sequence(params.cursor)) &&
      (params.status == null || ["CLOSED", "CANCELLED", "ABANDONED"].includes(String(params.status))) &&
      (params.q == null || typeof params.q === "string") &&
      (params.version === undefined || typeof params.version === "string")
    );
  if ((projectionResources as readonly string[]).includes(resource)) {
    return (
      Object.keys(params).every((key) => ["taskId", "version"].includes(key)) &&
      (params.version === undefined || typeof params.version === "string") &&
      (["task", "workflow"].includes(resource)
        ? typeof params.taskId === "string"
        : params.taskId === undefined)
    );
  }
  return (
    Object.keys(params).every((key) => ["taskId", "query", "session"].includes(key)) &&
    (resource === "cost" || typeof params.taskId === "string") &&
    (resource === "transcript" ? typeof params.session === "string" : params.session === undefined) &&
    (params.query === undefined || typeof params.query === "string")
  );
}

export function validJob(value: unknown): value is Job {
  if (
    !record(value) ||
    !sequence(value.id) ||
    !sequence(value.generation) ||
    typeof value.key !== "string" ||
    typeof value.binding !== "string" ||
    ![...projectionResources, ...directResources, "registry", "probe", "release-probe"].includes(
      value.resource as Resource,
    ) ||
    !record(value.params)
  )
    return false;
  const resource = value.resource as Resource;
  return (
    (["registry", "release-probe"].includes(resource)
      ? value.instance === undefined
      : validInstance(value.instance)) && parameters(resource, value.params)
  );
}

export function validReply(value: unknown): value is Reply {
  if (
    !record(value) ||
    !sequence(value.id) ||
    !sequence(value.generation) ||
    ![...projectionResources, ...directResources, "registry", "probe", "release-probe"].includes(
      value.resource as Resource,
    )
  )
    return false;
  if (value.ok === true) return Object.hasOwn(value, "value");
  if (value.ok !== false || !record(value.failure)) return false;
  const failure = value.failure;
  return (
    sequence(failure.status) &&
    failure.status >= 400 &&
    failure.status <= 599 &&
    typeof failure.code === "string" &&
    typeof failure.message === "string" &&
    typeof failure.retryable === "boolean" &&
    (failure.drift === undefined || failure.drift === true) &&
    (failure.scope === undefined ||
      ["instance", "task", "session", "resource"].includes(String(failure.scope)))
  );
}

export function unavailable(): UiError {
  return new UiError(
    503,
    "ledger_unavailable",
    "The ledger could not be read. Check it locally and retry.",
    true,
  );
}

export function failureReply(error: unknown): Failure {
  const safe = error instanceof UiError ? error : unavailable();
  return {
    status: safe.status,
    code: safe.code,
    message: safe.message,
    retryable: safe.retryable,
    scope: safe.scope,
    ...(error instanceof InputDrift ? { drift: true } : {}),
  };
}

export function fromFailure(failure: Failure): UiError {
  if (failure.drift) return new InputDrift();
  return new UiError(failure.status, failure.code, failure.message, failure.retryable, failure.scope);
}

/** Validate the private payload shape before a watcher or HTTP response consumes it. */
export function validDirectResult(resource: DirectResource, value: unknown): boolean {
  if (!record(value)) return false;
  if (resource === "notices")
    return (
      sequence(value.max) &&
      typeof value.tasks === "string" &&
      Array.isArray(value.milestones) &&
      Array.isArray(value.approvals)
    );
  if (resource === "session-activities")
    return (
      Array.isArray(value.activities) &&
      value.activities.every(record) &&
      ["live", "archive", "mixed"].includes(String(value.source)) &&
      Array.isArray(value.watchDirectories) &&
      value.watchDirectories.every(path)
    );
  return (
    sequence(value.status) &&
    value.status >= 200 &&
    value.status < 600 &&
    Array.isArray(value.headers) &&
    value.headers.every(
      (header) =>
        Array.isArray(header) && header.length === 2 && header.every((part) => typeof part === "string"),
    ) &&
    typeof value.body === "string"
  );
}

export type Probe = {
  identity: string;
  generation: number;
  watermark: string;
  lifetime: string;
  taskExists?: boolean;
};

export function sameProbe(left: Probe, right: Probe): boolean {
  return (
    left.identity === right.identity &&
    left.generation === right.generation &&
    left.watermark === right.watermark &&
    left.lifetime === right.lifetime
  );
}

export function isProbe(value: unknown): value is Probe {
  return (
    record(value) &&
    typeof value.identity === "string" &&
    typeof value.generation === "number" &&
    typeof value.watermark === "string" &&
    typeof value.lifetime === "string" &&
    (value.taskExists === undefined || typeof value.taskExists === "boolean")
  );
}

export function isProjection(value: unknown): value is { value: Dto; anchors: Anchor[] } {
  return (
    record(value) &&
    record(value.value) &&
    Array.isArray(value.anchors) &&
    value.anchors.every(
      (anchor) =>
        Array.isArray(anchor) && anchor.length === 2 && anchor.every((item) => typeof item === "string"),
    )
  );
}
