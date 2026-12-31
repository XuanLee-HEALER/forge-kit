import { resolve } from "node:path";
import type { Instance } from "../../instance-registry/registry";
import { taskNotFound, UiError } from "../http/http-error";
import type { BoundInstance } from "../http/instance-binding";
import { InputDrift } from "../projections/ledger-reader";
import { type Composition, type Dto, type Snapshot, combine, semanticJson } from "./snapshot";
export type { Freshness } from "./snapshot";
import { anchorVersion, anchorsStable, fixedAnchors } from "./anchors";
import {
  type DirectResource,
  type Params,
  type ProjectionResource,
  type Probe,
  isProbe,
  sameProbe,
  isProjection,
  unavailable,
  validInstance,
  validDirectResult,
} from "./protocol";
import { Scheduler } from "./scheduler";

type Scope = {
  bound: BoundInstance;
  key: string;
  probe?: Probe;
  entries: Map<string, Entry>;
  accessed: number;
};
type Entry = {
  scope: Scope;
  anchors: Set<string>;
  resource: ProjectionResource;
  params: Params;
  value?: Dto;
  version?: string;
  refreshed?: number;
  accessed: number;
  bytes: number;
  pending?: Promise<void>;
  staleObserved: boolean;
  failed?: unknown;
  retryAt: number;
  retryDrift?: boolean;
  combined?: Composition;
  combinedObserved?: boolean;
};
const refreshAfter = 30_000;
const expireAfter = 120_000;
const cooldown = 1_000;
const maximumEntries = 64;
const maximumBytes = 32 * 1024 * 1024;

/** Cache complete snapshots by physical binding and publish only after rechecking their inputs. */
export class ReadModel {
  private readonly scheduler: Scheduler;
  private readonly scopes = new Map<string, Scope>();
  private generation = 0;
  private closed = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly verify: (bound: BoundInstance) => void,
    private readonly notify: (
      instanceId: string,
      resource: string,
      taskId: string | undefined,
      refreshedAt: string,
    ) => void,
    private readonly identityChanged: (instanceId: string) => void = () => {},
    entry = resolve(import.meta.dir, "../http/server.ts"),
  ) {
    this.scheduler = new Scheduler(entry);
    this.timer = setInterval(() => this.tick(), 1_000);
    this.timer.unref();
  }

  private scope(bound: BoundInstance): Scope {
    this.verify(bound);
    if (this.closed) throw unavailable();
    const key = JSON.stringify([
      bound.revision,
      bound.binding,
      bound.instance.id,
      bound.instance.root,
      bound.database,
    ]);
    let scope = this.scopes.get(key);
    if (!scope) {
      scope = {
        bound,
        key,
        entries: new Map(),
        accessed: Date.now(),
      };
      this.scopes.set(key, scope);
    }
    scope.accessed = Date.now();
    return scope;
  }

  private check(scope: Scope): void {
    if (this.closed || this.scopes.get(scope.key) !== scope) throw unavailable();
    try {
      this.verify(scope.bound);
    } catch (error) {
      if (scope.probe && error instanceof UiError && error.code === "instance_offline") throw unavailable();
      throw error;
    }
    if (this.scopes.get(scope.key) !== scope) throw unavailable();
  }

  private job(
    scope: Scope,
    resource: ProjectionResource | DirectResource | "probe",
    params: Params,
    lane: "probe" | "light" | "heavy",
    binding = scope.key,
  ) {
    return this.scheduler.request(
      {
        generation: this.generation,
        resource,
        instance: scope.bound.instance,
        binding,
        params,
        key: JSON.stringify([this.generation, binding, resource, params]),
      },
      lane,
      scope.bound.instance.id,
    );
  }

  private async sample(scope: Scope, taskId?: string): Promise<Probe> {
    this.check(scope);
    let result: unknown;
    try {
      result = await this.job(scope, "probe", taskId === undefined ? {} : { taskId }, "probe");
      if (!isProbe(result)) throw unavailable();
    } catch (error) {
      this.check(scope);
      // An unavailable ledger invalidates every projection of this binding,
      // including its composed home and workspace snapshots and pending refreshes.
      if (!(error instanceof UiError && error.code === "ledger_busy")) scope.entries.clear();
      throw error;
    }
    this.check(scope);
    if (scope.probe && scope.probe.identity !== result.identity) {
      scope.entries.clear();
      this.identityChanged(scope.bound.instance.id);
    }
    const { taskExists, ...probe } = result;
    scope.probe = probe;
    if (taskId !== undefined) {
      if (taskExists === false) throw taskNotFound();
      if (taskExists !== true) throw unavailable();
    }
    return probe;
  }

  private version(entry: Entry, probe: Probe): string {
    return JSON.stringify([probe, anchorVersion(entry.anchors)]);
  }

  private entry(scope: Scope, resource: ProjectionResource, params: Params): Entry {
    const key = JSON.stringify([resource, params]);
    let entry = scope.entries.get(key);
    if (!entry) {
      entry = {
        scope,
        resource,
        params,
        anchors: new Set(fixedAnchors(scope.bound.instance.root)),
        accessed: Date.now(),
        staleObserved: false,
        retryAt: 0,
        bytes: 0,
      };
      scope.entries.set(key, entry);
    }
    return entry;
  }

  private retained(entry: Entry): void {
    this.check(entry.scope);
    if (entry.scope.entries.get(JSON.stringify([entry.resource, entry.params])) !== entry)
      throw unavailable();
  }

  private refresh(entry: Entry, probe: Probe, version: string): Promise<void> {
    if (entry.pending) return entry.pending;
    if (entry.retryAt > Date.now()) return Promise.resolve();
    entry.retryDrift = false;
    const { scope, resource, params } = entry;
    const paths = [...entry.anchors];
    const fileVersion = anchorVersion(paths);
    const versionForCache = JSON.stringify([
      probe,
      anchorVersion(fixedAnchors(scope.bound.instance.root)),
      Math.floor(Date.now() / refreshAfter),
    ]);
    entry.pending = Promise.resolve().then(async () => {
      try {
        this.retained(entry);
        if (this.version(entry, probe) !== version) throw new InputDrift();
        const binding = JSON.stringify([scope.key, probe.identity]);
        const result = await this.job(
          scope,
          resource,
          { ...params, version: versionForCache },
          resource === "instance" || resource === "home-light" ? "light" : "heavy",
          binding,
        );
        this.retained(entry);
        if (!isProjection(result)) throw unavailable();
        const current = await this.sample(
          scope,
          typeof params.taskId === "string" ? params.taskId : undefined,
        );
        this.retained(entry);
        if (
          !sameProbe(current, probe) ||
          anchorVersion(paths) !== fileVersion ||
          !anchorsStable(result.anchors)
        ) {
          throw new InputDrift();
        }
        entry.anchors = new Set(result.anchors.map(([path]) => path));
        const nextJson = JSON.stringify(result.value);
        const changed =
          !entry.value ||
          entry.failed !== undefined ||
          entry.staleObserved ||
          semanticJson(resource, entry.value) !== semanticJson(resource, result.value);
        entry.value = result.value;
        entry.bytes = Buffer.byteLength(nextJson);
        entry.version = this.version(entry, current);
        entry.refreshed = Math.max(Date.now(), (entry.refreshed ?? 0) + 1);
        entry.failed = undefined;
        entry.staleObserved = false;
        entry.retryAt = 0;
        if (changed && resource !== "workspace" && resource !== "home")
          this.notify(
            scope.bound.instance.id,
            resource,
            typeof params.taskId === "string" ? params.taskId : undefined,
            new Date(entry.refreshed).toISOString(),
          );
      } catch (error) {
        entry.failed = error;
        entry.retryDrift = error instanceof InputDrift;
        for (const item of scope.entries.values())
          if (item === entry || resource === "blueprint") item.combinedObserved = true;
        entry.retryAt = Date.now() + cooldown;
      } finally {
        entry.pending = undefined;
        if (
          this.scopes.get(scope.key) === scope &&
          !entry.failed &&
          (resource === "home" || resource === "workspace" || resource === "blueprint")
        )
          this.publishCombinations(scope);
        this.trim(entry);
      }
    });
    return entry.pending;
  }

  private snapshot(entry: Entry, stale: boolean): Snapshot {
    const result = {
      ...entry.value,
      freshness: {
        stale,
        refreshing: !!entry.pending,
        refreshed_at: entry.refreshed === undefined ? null : new Date(entry.refreshed).toISOString(),
      },
    };
    if (stale) entry.staleObserved = true;
    return result;
  }

  private async light(scope: Scope, resource: "home-light" | "instance"): Promise<Dto> {
    const result = await this.job(scope, resource, {}, "light");
    this.check(scope);
    if (!isProjection(result) || !anchorsStable(result.anchors)) throw unavailable();
    return result.value;
  }

  private publishCombinations(scope: Scope): void {
    const health = scope.entries.get(JSON.stringify(["blueprint", {}]));
    if (!scope.probe || !health?.value || this.stale(health, this.version(health, scope.probe))) return;
    for (const entry of scope.entries.values()) {
      if (
        (entry.resource !== "home" && entry.resource !== "workspace") ||
        !entry.value ||
        this.stale(entry, this.version(entry, scope.probe))
      )
        continue;
      const previous = entry.combined;
      if (previous?.task === entry.value && previous.blueprint === health.value) continue;
      const next = combine(entry.resource, entry.value, health.value, previous);
      entry.combined = next;
      if (
        !previous ||
        entry.combinedObserved ||
        JSON.stringify(previous.value) !== JSON.stringify(next.value)
      )
        this.notify(
          scope.bound.instance.id,
          entry.resource,
          undefined,
          new Date(next.refreshed).toISOString(),
        );
      entry.combinedObserved = false;
    }
  }

  private overlay(scope: Scope, resource: ProjectionResource, value: Snapshot): Snapshot {
    if (resource !== "home" && resource !== "workspace") return value;
    const entry = this.entry(scope, resource, {});
    const health = this.entry(scope, "blueprint", {});
    const stale =
      value.freshness.stale || !scope.probe || this.stale(health, this.version(health, scope.probe));
    if (stale) entry.combinedObserved = true;
    const combined = entry.combined;
    return {
      ...(combined?.value ?? value),
      freshness: {
        stale: stale || !combined,
        refreshing: value.freshness.refreshing || !!health.pending,
        refreshed_at: combined ? new Date(combined.refreshed).toISOString() : null,
      },
    };
  }

  /** Return stale values immediately while scheduling the corresponding complete refresh. */
  async read(
    bound: BoundInstance,
    resource: ProjectionResource,
    params: Params = {},
    light = false,
  ): Promise<Snapshot> {
    const scope = this.scope(bound);
    let probe: Probe;
    try {
      probe = await this.sample(scope, typeof params.taskId === "string" ? params.taskId : undefined);
    } catch (error) {
      this.check(scope);
      const entry = this.entry(scope, resource, params);
      if (entry.value && error instanceof UiError && error.code === "ledger_busy") {
        entry.failed = error;
        entry.retryAt = Date.now() + cooldown;
        return this.overlay(scope, resource, this.snapshot(entry, true));
      }
      scope.entries.delete(JSON.stringify([resource, params]));
      if (resource !== "home" && resource !== "instance") throw error;
      const value = await this.light(scope, resource === "home" ? "home-light" : "instance");
      return { ...value, freshness: { stale: true, refreshing: false, refreshed_at: null } };
    }
    const entry = this.entry(scope, resource, params);
    const version = this.version(entry, probe);
    entry.accessed = Date.now();
    const stale = this.stale(entry, version);
    if (stale) void this.refresh(entry, probe, version);
    if (resource === "home" || resource === "workspace") {
      const health = this.entry(scope, "blueprint", {});
      health.accessed = Date.now();
      const healthVersion = this.version(health, probe);
      if (this.stale(health, healthVersion)) void this.refresh(health, probe, healthVersion);
    }
    if (entry.value) {
      this.retained(entry);
      return this.overlay(scope, resource, this.snapshot(entry, stale));
    }
    if (light && resource === "home") {
      entry.staleObserved = true;
      const value = await this.light(scope, "home-light");
      this.retained(entry);
      if (entry.value)
        return this.overlay(
          scope,
          resource,
          this.snapshot(entry, this.stale(entry, this.version(entry, scope.probe ?? probe))),
        );
      return this.overlay(scope, resource, {
        ...value,
        freshness: { stale: true, refreshing: !!entry.pending, refreshed_at: null },
      });
    }
    await entry.pending;
    this.retained(entry);
    if (!entry.value) throw entry.failed ?? unavailable();
    return this.overlay(
      scope,
      resource,
      this.snapshot(entry, this.stale(entry, this.version(entry, scope.probe ?? probe))),
    );
  }

  private stale(entry: Entry, version: string): boolean {
    return (
      !entry.value ||
      entry.version !== version ||
      entry.failed !== undefined ||
      Date.now() - (entry.refreshed ?? 0) >= refreshAfter
    );
  }

  /** L3 and watcher reads share the IPC boundary but never enter the snapshot cache. */
  async run<T = unknown>(
    bound: BoundInstance,
    resource: DirectResource | "instance",
    params: Params = {},
  ): Promise<T> {
    const scope = this.scope(bound);
    if (resource === "instance") {
      return (await this.light(scope, "instance")) as T;
    }
    const before = await this.sample(scope).catch(() => undefined);
    const value = await this.job(scope, resource, params, resource === "notices" ? "light" : "heavy");
    this.check(scope);
    const after = await this.sample(scope).catch(() => undefined);
    this.check(scope);
    if (before?.identity !== after?.identity || !validDirectResult(resource, value)) throw unavailable();
    return value as T;
  }

  async registry(path: string): Promise<Instance[]> {
    const result = await this.scheduler.request(
      {
        generation: 0,
        key: JSON.stringify(["registry", path]),
        binding: path,
        resource: "registry",
        params: { path },
      },
      "registry",
      path,
    );
    if (!Array.isArray(result) || !result.every(validInstance)) throw unavailable();
    return result;
  }

  private tick(): void {
    const now = Date.now();
    for (const scope of this.scopes.values()) {
      for (const [key, entry] of scope.entries) {
        if (!entry.pending && now - entry.accessed > expireAfter) scope.entries.delete(key);
        else if (
          !entry.pending &&
          now >= entry.retryAt &&
          (entry.retryDrift ||
            (entry.failed === undefined &&
              entry.refreshed !== undefined &&
              now - entry.refreshed >= refreshAfter))
        ) {
          void this.sample(scope, typeof entry.params.taskId === "string" ? entry.params.taskId : undefined)
            .then((probe) => {
              this.retained(entry);
              return this.refresh(entry, probe, this.version(entry, probe));
            })
            .catch(() => {
              entry.retryDrift = false;
              entry.retryAt = Date.now() + cooldown;
              entry.failed = unavailable();
            });
        }
      }
      if (!scope.entries.size && now - scope.accessed > expireAfter) this.scopes.delete(scope.key);
    }
    this.trim();
  }

  private trim(protectedEntry?: Entry): void {
    const entries = [...this.scopes.values()].flatMap((scope) => [...scope.entries.values()]);
    let count = entries.length;
    let bytes = entries.reduce((total, entry) => total + entry.bytes + (entry.combined?.bytes ?? 0), 0);
    for (const entry of entries.sort((a, b) => a.accessed - b.accessed)) {
      if (count <= maximumEntries && bytes <= maximumBytes) break;
      if (entry.pending || entry === protectedEntry) continue;
      entry.scope.entries.delete(JSON.stringify([entry.resource, entry.params]));
      count--;
      bytes -= entry.bytes + (entry.combined?.bytes ?? 0);
    }
  }

  invalidate(instanceId?: string): void {
    if (instanceId === undefined) this.generation++;
    for (const [key, scope] of this.scopes)
      if (instanceId === undefined || scope.bound.instance.id === instanceId) this.scopes.delete(key);
    this.scheduler.invalidate(instanceId);
  }

  close(): void {
    this.closed = true;
    clearInterval(this.timer);
    this.scopes.clear();
    this.scheduler.close();
  }
}
