// Only stage-perf opts into this preload. Observe the real server's timers
// and stream delivery without changing the bundle, frame, or scheduling.
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync } from "node:fs";
import { frameId, hostTime } from "./timing";

const path = process.env.FORGE_LIVE_OBSERVATION;
if (!path) throw new Error("missing observation sink");
const record = (value: object) => appendFileSync(path, JSON.stringify(value) + "\n");
record({ kind: "clock", at: hostTime() });

const context = new AsyncLocalStorage<{ scheduled: number; released: number }>();
const schedule = globalThis.setTimeout;
globalThis.setTimeout = Object.assign(
  (callback: (...args: unknown[]) => unknown, delay?: number, ...args: unknown[]) => {
    if (delay !== 200) return schedule(callback, delay, ...args);
    const scheduled = hostTime();
    return schedule(
      (...values: unknown[]) => context.run({ scheduled, released: hostTime() }, () => callback(...values)),
      delay,
      ...args,
    );
  },
  schedule,
) as typeof setTimeout;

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
