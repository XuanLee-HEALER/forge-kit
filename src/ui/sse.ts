import { randomUUID } from "node:crypto";
import { basename, dirname } from "node:path";
import { directoryObserver } from "./directory-observer";
import { notFound } from "./http-error";
import { instancesAt } from "./instances";
import { type Notice, watchLedger } from "./ledger-watcher";
import type { Instance } from "./registry";
import { redactUiValue } from "./response-redaction";

const bufferLimit = 128;
const encoder = new TextEncoder();
const connected = encoder.encode(": connected\n\n");

type Client = {
  send: (frame: Uint8Array) => void;
  close: () => void;
};
type Frame = { seq: number; bytes: Uint8Array };
type Scope = {
  instance: Instance | null;
  token: string;
  seq: number;
  buffer: Frame[];
  clients: Set<Client>;
  ledger?: ReturnType<typeof watchLedger>;
};

const scopeKey = (instance: Instance | null) => instance?.id ?? "";
const sameBinding = (left: Instance, right: Instance | undefined) =>
  left.root === right?.root && left.registered_at === right.registered_at;

function eventFrame(scope: Scope, seq: number, { event, data }: Notice): Uint8Array {
  return encoder.encode(
    `id: ${scope.token}.${seq}\nevent: ${event}\ndata: ${JSON.stringify(redactUiValue(data))}\n\n`,
  );
}

/** Share file observation per bound scope and keep a finite in-process replay window. */
export function createSseHub(registryPath: string, preview?: Instance) {
  const generation = randomUUID();
  const scopes = new Map<string, Scope>();
  let registry: ReturnType<typeof directoryObserver> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let currentRegistry: string | undefined;
  let closed = false;
  let activeClients = 0;

  function record(scope: Scope, notice: Notice) {
    const seq = ++scope.seq;
    const bytes = eventFrame(scope, seq, notice);
    scope.buffer.push({ seq, bytes });
    if (scope.buffer.length > bufferLimit) scope.buffer.shift();
    for (const client of scope.clients) client.send(bytes);
  }

  /** Publish registration changes before discarding revoked bindings, timers, and buffered frames. */
  function updateBindings(instances: Instance[] | null) {
    const signature = JSON.stringify(instances);
    if (signature === currentRegistry) return;
    currentRegistry = signature;
    for (const scope of scopes.values()) {
      record(scope, { event: "registry.updated", data: {} });
      if (
        scope.instance &&
        !sameBinding(
          scope.instance,
          instances?.find(({ id }) => id === scope.instance?.id),
        )
      ) {
        for (const client of scope.clients) client.close();
      }
    }
  }

  function scanRegistry() {
    try {
      const instances = instancesAt(registryPath, preview);
      updateBindings(instances);
      return instances;
    } catch (error) {
      updateBindings(null);
      throw error;
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      registry?.refresh();
      try {
        scanRegistry();
      } catch {
        // A later replacement can restore registration. Invalid bindings are already closed.
      }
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
    currentRegistry = undefined;
  }

  function stillBound(scope: Scope): boolean {
    if (scopes.get(scopeKey(scope.instance)) !== scope) return false;
    try {
      scanRegistry();
      return scopes.get(scopeKey(scope.instance)) === scope;
    } catch {
      return false;
    }
  }

  function resume(scope: Scope, lastId: string | null, client: Client) {
    const prefix = `${scope.token}.`;
    const cursor = lastId?.startsWith(prefix) ? lastId.slice(prefix.length) : "";
    const previousSeq = /^[0-9]+$/.test(cursor) ? Number(cursor) : -1;
    const firstBuffered = scope.buffer[0]?.seq ?? scope.seq + 1;
    if (Number.isSafeInteger(previousSeq) && previousSeq >= firstBuffered - 1 && previousSeq <= scope.seq) {
      for (const frame of scope.buffer) if (frame.seq > previousSeq) client.send(frame.bytes);
    } else {
      client.send(
        eventFrame(scope, scope.seq, {
          event: "snapshot.required",
          data: {
            instance_id: scope.instance?.id ?? null,
            reason: lastId === null ? "initial" : "cursor_unavailable",
          },
        }),
      );
    }
  }

  /** Install observation before taking the first snapshot. End both stream and observation on cleanup. */
  function subscribe(instanceId: string | null, lastId: string | null, signal: AbortSignal) {
    if (closed) throw notFound();
    watchRegistry();
    let instance: Instance | null = null;
    try {
      const instances = scanRegistry();
      if (instanceId !== null) {
        instance = instances.find((entry) => entry.id === instanceId) ?? null;
        if (instance === null) throw notFound("The instance is not registered.");
      }
    } catch (error) {
      if (!activeClients) stopRegistry();
      throw error;
    }

    const key = scopeKey(instance);
    let scope = scopes.get(key);
    if (!scope) {
      scope = {
        instance,
        token: `${generation}.${key || "registry"}.${randomUUID()}`,
        seq: 0,
        buffer: [],
        clients: new Set(),
      };
      scopes.set(key, scope);
    }
    const subscribed = scope;
    let release = () => {};
    return new ReadableStream<Uint8Array>({
      start(controller) {
        let ended = false;
        function stop() {
          if (ended) return;
          ended = true;
          signal.removeEventListener("abort", client.close);
          subscribed.clients.delete(client);
          activeClients--;
          if (!subscribed.clients.size) {
            subscribed.ledger?.close();
            scopes.delete(key);
          }
          if (!activeClients) stopRegistry();
        }
        const client: Client = {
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
        signal.addEventListener("abort", client.close, { once: true });
        if (signal.aborted) {
          client.close();
          return;
        }
        const firstWatch = instance !== null && !subscribed.ledger;
        client.send(connected);
        resume(subscribed, lastId, client);
        if (firstWatch && instance !== null && !ended) {
          subscribed.ledger = watchLedger(
            instance.id,
            instance.root,
            () => stillBound(subscribed),
            (notice) => record(subscribed, notice),
          );
          subscribed.ledger.start();
        }
      },
      cancel() {
        release();
      },
    });
  }

  return {
    subscribe,
    get activeClients() {
      return activeClients;
    },
    close() {
      if (closed) return;
      closed = true;
      for (const scope of scopes.values()) for (const client of scope.clients) client.close();
      stopRegistry();
    },
  };
}
