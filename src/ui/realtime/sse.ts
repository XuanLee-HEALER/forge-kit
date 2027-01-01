import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import { directoryObserver } from "./directory-observer";
import { notFound } from "../http/http-error";
import type { BoundInstance, InstanceBindings } from "../http/instance-binding";
import type { ReadModel } from "../read-model/model";
import { type Notice, watchLedger } from "./ledger-watcher";
import type { Instance } from "../../instance-registry/registry";
import { redactUiValue } from "../../instance-registry/response-redaction";
import { watchSessions, type ActivitySnapshot } from "../sessions/observer";

const bufferLimit = 128;
const encoder = new TextEncoder();
const connected = encoder.encode(": connected\n\n");

type Client = {
  opened: boolean;
  replayReady: boolean;
  send: (frame: Uint8Array) => void;
  close: () => void;
};
type Frame = { seq: number; bytes: Uint8Array };
type Scope = {
  instance: Instance | null;
  bound?: BoundInstance;
  taskId: string | null;
  token: string;
  seq: number;
  buffer: Frame[];
  clients: Set<Client>;
  sessions?: ReturnType<typeof watchSessions>;
  ready?: Promise<void>;
  initialized?: boolean;
  deferred: Notice[];
};
type LedgerWatch = {
  bound: BoundInstance;
  scopes: Set<Scope>;
  watcher: ReturnType<typeof watchLedger>;
  health?: Notice;
  ready?: Promise<void>;
};

const scopeKey = (instance: Instance | null, taskId: string | null) =>
  taskId === null ? (instance?.id ?? "") : JSON.stringify([instance?.id, taskId]);

function eventFrame(scope: Scope, seq: number, { event, data }: Notice): Uint8Array {
  return encoder.encode(
    `id: ${scope.token}.${seq}\nevent: ${event}\ndata: ${JSON.stringify(redactUiValue(data))}\n\n`,
  );
}

/** Share file observation per bound scope and keep a finite in-process replay window. */
export function createSseHub(
  registryPath: string,
  preview: Instance | undefined,
  bindings: InstanceBindings,
  model: ReadModel,
  refreshRegistry: () => Promise<BoundInstance[]>,
) {
  const generation = randomUUID();
  const scopes = new Map<string, Scope>();
  const ledgers = new Map<string, LedgerWatch>();
  let registry: ReturnType<typeof directoryObserver> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let currentRegistry: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let activeClients = 0;

  function record(scope: Scope, notice: Notice, force = false) {
    const seq = ++scope.seq;
    const bytes = eventFrame(scope, seq, notice);
    scope.buffer.push({ seq, bytes });
    if (scope.buffer.length > bufferLimit) scope.buffer.shift();
    for (const client of scope.clients) if (force || client.replayReady) client.send(bytes);
  }

  /** Publish registration changes before discarding revoked bindings, timers, and buffered frames. */
  function updateBindings(instances: BoundInstance[] | null) {
    const signature = JSON.stringify(instances);
    if (closed || signature === currentRegistry) return;
    currentRegistry = signature;
    const registered = new Map((instances ?? []).map((bound) => [bound.instance.id, bound]));
    const global = scopes.get("");
    if (global) {
      global.buffer.length = 0;
      global.deferred.length = 0;
    }
    for (const [id, ledger] of ledgers) {
      const next = registered.get(id);
      if (next?.revision === ledger.bound.revision) continue;
      ledger.watcher.close();
      ledgers.delete(id);
      if (global && next?.binding === ledger.bound.binding && next.database !== ledger.bound.database)
        record(global, {
          event: "instance.health",
          data: { instance_id: id, available: false, reason: "ledger_unavailable" },
        });
    }
    for (const scope of scopes.values()) {
      const bound = scope.instance ? registered.get(scope.instance.id) : undefined;
      const databaseChanged =
        !!scope.bound &&
        !!bound &&
        scope.bound.binding === bound.binding &&
        scope.bound.database !== bound.database;
      const revoked =
        !!scope.instance && (!bound || scope.bound?.binding !== bound.binding || databaseChanged);
      if (databaseChanged)
        record(
          scope,
          {
            event: "instance.health",
            data: { instance_id: scope.instance!.id, available: false, reason: "ledger_unavailable" },
          },
          true,
        );
      record(scope, { event: "registry.updated", data: {} }, revoked);
      if (!scope.instance) continue;
      if (revoked) {
        for (const client of scope.clients) client.close();
      } else scope.bound = bound;
    }
    if (global) for (const bound of registered.values()) attachLedger(bound, global);
    for (const scope of scopes.values()) if (scope.bound) attachLedger(scope.bound, scope);
  }

  function scanRegistry() {
    try {
      const instances = bindings.list();
      updateBindings(instances);
      return instances;
    } catch (error) {
      updateBindings(null);
      throw error;
    }
  }

  function schedule() {
    if (closed) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      registry?.refresh();
      void refreshRegistry().catch(() => {});
    }, 200);
  }

  function watchRegistry() {
    if (registry || preview) return;
    const parent = dirname(registryPath);
    registry = directoryObserver(dirname(parent), parent, [basename(registryPath)], false, schedule);
    registry.refresh();
  }

  function stopRegistry() {
    clearTimeout(timer);
    timer = undefined;
    registry?.close();
    registry = undefined;
  }

  function stillBound(scope: Scope): boolean {
    const key = scopeKey(scope.instance, scope.taskId);
    if (scopes.get(key) !== scope) return false;
    try {
      if (scope.bound) bindings.verify(scope.bound);
      return scopes.get(key) === scope;
    } catch {
      void refreshRegistry().catch(() => {});
      return false;
    }
  }

  /** Share one bound ledger observer across global, instance and task streams. */
  function attachLedger(bound: BoundInstance, scope: Scope): LedgerWatch {
    const { instance } = bound;
    const existing = ledgers.get(instance.id);
    if (existing) {
      existing.scopes.add(scope);
      return existing;
    }
    const subscribers = new Set([scope]);
    const watcher = watchLedger(
      instance.id,
      instance.root,
      () => {
        if (ledgers.get(instance.id) !== ledger) return false;
        try {
          bindings.verify(bound);
          return ledgers.get(instance.id) === ledger;
        } catch {
          void refreshRegistry().catch(() => {});
          return false;
        }
      },
      (notice) => {
        if (notice.event === "instance.health") ledger.health = notice;
        if (ledger.ready) return; // The first snapshot is emitted before the initial health notice.
        for (const subscriber of subscribers) record(subscriber, notice);
      },
      () => {
        for (const subscriber of subscribers) void subscriber.sessions?.refresh();
      },
      (params) => {
        return model.run(bound, "notices", params);
      },
    );
    const ledger: LedgerWatch = { bound, scopes: subscribers, watcher };
    ledgers.set(instance.id, ledger);
    ledger.ready = watcher.start().finally(() => {
      ledger.ready = undefined;
      if (ledgers.get(instance.id) !== ledger || !ledger.health) return;
      for (const subscriber of subscribers) {
        if (!subscriber.initialized) continue;
        record(subscriber, ledger.health);
        record(subscriber, {
          event: "snapshot.required",
          data: { instance_id: instance.id, reason: "ledger_reopened" },
        });
      }
    });
    return ledger;
  }

  function detachLedger(scope: Scope) {
    for (const [id, ledger] of ledgers) {
      ledger.scopes.delete(scope);
      if (ledger.scopes.size) continue;
      ledger.watcher.close();
      ledgers.delete(id);
    }
  }

  function resume(scope: Scope, lastId: string | null, connectedSeq: number, client: Client) {
    const prefix = `${scope.token}.`;
    const cursor = lastId?.startsWith(prefix) ? lastId.slice(prefix.length) : "";
    const previousSeq = lastId === null ? connectedSeq : /^[0-9]+$/.test(cursor) ? Number(cursor) : -1;
    const firstBuffered = scope.buffer[0]?.seq ?? scope.seq + 1;
    if (Number.isSafeInteger(previousSeq) && previousSeq >= firstBuffered - 1 && previousSeq <= scope.seq) {
      // First connections must replay changes observed while initialization was pending.
      if (lastId === null)
        client.send(
          eventFrame(scope, previousSeq, {
            event: "snapshot.required",
            data: { instance_id: scope.instance?.id ?? null, reason: "initial" },
          }),
        );
      for (const frame of scope.buffer) if (frame.seq > previousSeq) client.send(frame.bytes);
    } else {
      client.send(
        eventFrame(scope, scope.seq, {
          event: "snapshot.required",
          data: {
            instance_id: scope.instance?.id ?? null,
            reason: "cursor_unavailable",
          },
        }),
      );
    }
  }

  /** Install observation before taking the first snapshot. End both stream and observation on cleanup. */
  async function subscribe(
    instanceId: string | null,
    lastId: string | null,
    signal: AbortSignal,
    taskId: string | null = null,
  ) {
    if (closed) throw notFound();
    watchRegistry();
    let instance: Instance | null = null;
    let bound: BoundInstance | undefined;
    let instances: BoundInstance[];
    try {
      instances = scanRegistry();
      if (instanceId !== null) {
        bound = instances.find((entry) => entry.instance.id === instanceId);
        instance = bound?.instance ?? null;
        if (instance === null) throw notFound("The instance is not registered.");
      }
    } catch (error) {
      if (!activeClients) {
        clearInterval(heartbeat);
        heartbeat = undefined;
      }
      throw error;
    }

    const key = scopeKey(instance, taskId);
    let scope = scopes.get(key);
    const first = scope === undefined;
    if (!scope) {
      scope = {
        instance,
        bound,
        taskId,
        token: `${generation}.${instance?.id ?? "registry"}.${randomUUID()}`,
        seq: 0,
        buffer: [],
        clients: new Set(),
        deferred: [],
      };
      scopes.set(key, scope);
    }
    const subscribed = scope;
    if (instance && taskId !== null && first) {
      subscribed.sessions = watchSessions(
        instance,
        taskId,
        () => stillBound(subscribed),
        (notice) => record(subscribed, notice),
        () => {
          subscribed.buffer.length = 0;
          record(subscribed, {
            event: "snapshot.required",
            data: { instance_id: instance?.id, task_id: taskId, reason: "sessions_changed" },
          });
        },
        () => model.run<ActivitySnapshot>(subscribed.bound!, "session-activities", { taskId }),
      );
    }
    let release = () => {};
    const opening = Promise.withResolvers<void>();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let ended = false;
        function stop() {
          if (ended) return;
          ended = true;
          opening.resolve();
          signal.removeEventListener("abort", client.close);
          subscribed.clients.delete(client);
          activeClients--;
          if (!subscribed.clients.size) {
            subscribed.sessions?.close();
            detachLedger(subscribed);
            scopes.delete(key);
          }
          if (!activeClients) {
            clearInterval(heartbeat);
            heartbeat = undefined;
          }
        }
        const client: Client = {
          opened: false,
          replayReady: false,
          send(bytes) {
            if (ended) return;
            if ((controller.desiredSize ?? 0) < -bufferLimit) client.close();
            else controller.enqueue(bytes);
          },
          close() {
            if (ended) return;
            stop();
            controller.close();
          },
        };
        release = stop;
        subscribed.clients.add(client);
        activeClients++;
        heartbeat ??= setInterval(() => {
          const bytes = encoder.encode(": heartbeat\n\n");
          for (const scope of scopes.values())
            for (const client of scope.clients) if (client.opened) client.send(bytes);
        }, 1000);
        signal.addEventListener("abort", client.close, { once: true });
        if (signal.aborted) {
          client.close();
          return;
        }
        const observed = (bound ? [bound] : instances).map((entry) => attachLedger(entry, subscribed));
        const pending = observed.flatMap(({ ready }) => (ready ? [ready] : []));
        const ledgerReady = pending.length ? Promise.all(pending) : undefined;
        if (first) {
          const sessionReady = subscribed.sessions?.refresh();
          if (ledgerReady || sessionReady)
            subscribed.ready = Promise.all([ledgerReady, sessionReady]).then(() => {});
        }
        // A reconnect must observe current session ownership before buffered activity is replayed.
        const reconciliation = !first && lastId !== null ? subscribed.sessions?.refresh(true) : undefined;
        if (ended) return;
        const connectedSeq = subscribed.seq;
        // The browser revalidates snapshots on HTTP open. Establish the shared
        // ledger baseline before that point so later commits cannot enter it silently.
        const open = () => {
          if (ended || !stillBound(subscribed)) {
            client.close();
            return;
          }
          client.opened = true;
          client.send(connected);
          opening.resolve();
        };
        if (ledgerReady) void ledgerReady.then(open, client.close);
        else open();
        const ready = () => {
          if (ended || !stillBound(subscribed)) {
            client.close();
            return;
          }
          client.replayReady = true;
          const initial = !subscribed.initialized;
          subscribed.initialized = true;
          resume(subscribed, lastId, connectedSeq, client);
          if (!ended && initial) {
            for (const ledger of ledgers.values())
              if (ledger.scopes.has(subscribed) && ledger.health) record(subscribed, ledger.health);
          }
          if (!ended && initial)
            for (const notice of subscribed.deferred.splice(0)) record(subscribed, notice);
        };
        if (subscribed.ready || reconciliation || !client.opened)
          void Promise.all([subscribed.ready, reconciliation, opening.promise]).then(ready, client.close);
        else ready();
      },
      cancel() {
        release();
      },
    });
    await opening.promise;
    return stream;
  }

  return {
    start: watchRegistry,
    updateBindings,
    updated(instanceId: string, resource: string, taskId?: string, refreshedAt?: string) {
      for (const scope of scopes.values()) {
        if (scope.instance && scope.instance.id !== instanceId) continue;
        if (scope.taskId && taskId && scope.taskId !== taskId) continue;
        if (!stillBound(scope)) continue;
        const notice = {
          event: "readmodel.updated",
          data: { instance_id: instanceId, resource, task_id: taskId, refreshed_at: refreshedAt },
        };
        if (scope.initialized) record(scope, notice);
        else {
          scope.deferred.push(notice);
          if (scope.deferred.length > bufferLimit) scope.deferred.shift();
        }
      }
    },
    revoke(instanceId: string) {
      const global = scopes.get("");
      if (global) {
        global.buffer.length = 0;
        global.deferred.length = 0;
        record(global, { event: "registry.updated", data: {} });
      }
      void refreshRegistry().catch(() => {});
      for (const scope of scopes.values()) {
        if (scope.instance?.id !== instanceId) continue;
        record(scope, { event: "registry.updated", data: {} }, true);
        for (const client of scope.clients) client.close();
      }
    },
    subscribe,
    get activeClients() {
      return activeClients;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const scope of scopes.values()) for (const client of scope.clients) client.close();
      stopRegistry();
      clearInterval(heartbeat);
    },
  };
}
