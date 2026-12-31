// Only stage-perf opts into this preload. Observe the real server's timers
// and stream delivery without changing the bundle, frame, or scheduling.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { frameId, hostTime } from "./timing";

const path = process.env.FORGE_LIVE_OBSERVATION;
if (!path) throw new Error("missing observation sink");
const record = (value: object) => appendFileSync(path, JSON.stringify(value) + "\n");
record({ kind: "clock", at: hostTime() });

const context = new AsyncLocalStorage<{ timerId: number; scheduled: number; released: number }>();
const pending = new Map<ReturnType<typeof setTimeout>, number>();
let sequence = 0;
const cancel = globalThis.clearTimeout;
const schedule = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (callback: (...args: unknown[]) => unknown, delay?: number, ...args: unknown[]) => {
    if (delay !== 200) return schedule(callback, delay, ...args);
    const scheduled = hostTime();
    const timerId = ++sequence;
    const timer = schedule(
      (...values: unknown[]) => {
        const released = hostTime();
        pending.delete(timer);
        record({ kind: "timer", action: "release", timerId, at: released });
        return context.run({ timerId, scheduled, released }, () => callback(...values));
      },
      delay,
      ...args,
    );
    pending.set(timer, timerId);
    record({ kind: "timer", action: "schedule", timerId, at: scheduled });
    return timer;
  },
  schedule,
) as typeof setTimeout;

globalThis.clearTimeout = (timer) => {
  const timerId = pending.get(timer as ReturnType<typeof setTimeout>);
  if (timerId !== undefined) {
    const at = hostTime();
    pending.delete(timer as ReturnType<typeof setTimeout>);
    Reflect.apply(cancel, globalThis, [timer]);
    record({ kind: "timer", action: "cancel", timerId, at });
    return;
  }
  Reflect.apply(cancel, globalThis, [timer]);
};

const enqueue = ReadableStreamDefaultController.prototype.enqueue;
ReadableStreamDefaultController.prototype.enqueue = function (chunk?: unknown) {
  const delivered = hostTime();
  enqueue.call(this, chunk);
  if (!(chunk instanceof Uint8Array)) return;
  const frame = new TextDecoder().decode(chunk);
  if (!frame.includes("\nevent: ledger.milestone\n")) return;
  const id = /^id: (.+)$/m.exec(frame)?.[1];
  if (id) record({ kind: "delivery", id: frameId(id), delivered, debounce: context.getStore() ?? null });
};
