import { randomUUID } from "node:crypto";
import { pruneRegistry, readRegistrySnapshot } from "../../instance-registry/registry";
import { UiError } from "../http/http-error";
import { backgroundResponse } from "../http/background-response";
import { InputDrift } from "../projections/ledger-reader";
import { LedgerProbe } from "../projections/ledger-probe";
import { MaterializeCache, materialize, type MaterializeParams } from "../projections/materialize";
import { ProjectionInputs } from "../projections/projection-witness";
import { readNoticeBaseline } from "../realtime/ledger-watcher";
import { inspectSessions } from "../sessions/sessions";
import { anchor, anchorsStable, fixedAnchors } from "./anchors";
import {
  type DirectResource,
  type Job,
  type ProjectionResource,
  type Reply,
  failureReply,
  projectionResources,
  validJob,
} from "./protocol";

const probes = new Map<string, { binding: string; probe: LedgerProbe; lifetime: string }>();
const caches = new Map<string, MaterializeCache>();
const maximumBindings = 32;

function retained<T>(map: Map<string, T>, key: string, create: () => T, dispose?: (value: T) => void): T {
  const previous = map.get(key);
  map.delete(key);
  const value = previous ?? create();
  map.set(key, value);
  if (map.size > maximumBindings) {
    const oldest = map.keys().next().value!;
    if (dispose) dispose(map.get(oldest)!);
    map.delete(oldest);
  }
  return value;
}

function releaseProbe(instanceId: string): void {
  probes.get(instanceId)?.probe.close();
  probes.delete(instanceId);
}

async function execute(job: Job): Promise<unknown> {
  if (job.resource === "registry") {
    try {
      const path = job.params.path as string;
      pruneRegistry(path);
      return readRegistrySnapshot(path).registry.instances;
    } catch {
      throw new UiError(
        503,
        "registry_unavailable",
        "The UI registry is unavailable. Check it locally and retry.",
        true,
      );
    }
  }
  if (job.resource === "release-probe") {
    releaseProbe(job.params.instanceId as string);
    return null;
  }
  const instance = job.instance!;
  if (job.resource === "probe") {
    if (probes.get(instance.id)?.binding !== job.binding) releaseProbe(instance.id);
    const probe = retained(
      probes,
      instance.id,
      () => ({ binding: job.binding, probe: new LedgerProbe(), lifetime: randomUUID() }),
      ({ probe }) => probe.close(),
    );
    return {
      ...probe.probe.sample(instance.root, job.params.taskId as string | undefined),
      lifetime: probe.lifetime,
    };
  }
  if ((projectionResources as readonly string[]).includes(job.resource)) {
    const cache = retained(caches, job.binding, () => new MaterializeCache());
    const resource = job.resource as ProjectionResource;
    const params = job.params as MaterializeParams;
    const inputs = new ProjectionInputs();
    let value = inputs.collect(() => materialize(instance, resource, params, cache));
    if (
      (resource === "instance" || resource === "home-light") &&
      "unavailable_reason" in value &&
      value.unavailable_reason
    ) {
      return { value, anchors: [] };
    }
    const checked = inputs.unstable();
    let observed = inputs;
    if (checked.repair) {
      observed = new ProjectionInputs(checked.repair);
      value = observed.collect(() => materialize(instance, resource, params, new MaterializeCache()));
    }
    const anchors = [...new Set([...fixedAnchors(instance.root), ...observed.anchorPaths()])].map(anchor);
    if (!observed.unstable().stable || !anchorsStable(anchors)) throw new InputDrift();
    return { value, anchors };
  }
  if (job.resource === "notices") return readNoticeBaseline(instance.root, job.params);
  if (job.resource === "session-activities") {
    const result = inspectSessions(instance, job.params.taskId as string, undefined, undefined, () => {});
    return {
      activities: result.activities,
      source: result.response.source,
      watchDirectories: result.watchDirectories,
    };
  }
  const response = await backgroundResponse(instance, job.resource as DirectResource, job.params);
  return {
    status: response.status,
    headers: Array.from(response.headers.entries()),
    body: Buffer.from(await response.arrayBuffer()).toString("base64"),
  };
}

/** A private IPC child never enters the HTTP server launch path. */
export function workerEntry(): boolean {
  if (!process.send || !process.connected) return false;
  let active = false;
  process.on("message", async (message) => {
    if (active || !validJob(message)) {
      process.exit(1);
      return;
    }
    active = true;
    let reply: Reply;
    const { id, generation, resource } = message;
    try {
      reply = { id, generation, resource, ok: true, value: await execute(message) };
    } catch (error) {
      reply = { id, generation, resource, ok: false, failure: failureReply(error) };
    }
    active = false;
    process.send?.(reply);
  });
  process.on("disconnect", () => {
    for (const { probe } of probes.values()) probe.close();
    process.exit(0);
  });
  return true;
}
