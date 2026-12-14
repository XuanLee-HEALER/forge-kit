import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { subscribe } from "./sse-fixture";

const server = { port: 1234 } as Parameters<typeof subscribe>[0];

afterEach(() => mock.restore());

/** Advance fixture deadlines while allowing fetch and ReadableStream promises to settle between timers. */
function controlledClock() {
  let now = 0;
  let sequence = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  const schedule = (delay: number, run: () => void) => {
    const id = ++sequence;
    timers.set(id, { at: now + delay, run });
    return id;
  };
  spyOn(Date, "now").mockImplementation(() => now);
  const scheduleTimeout = (callback: TimerHandler, delay = 0, ...args: unknown[]) => {
    if (typeof callback !== "function") throw new Error("Expected a timer callback");
    return schedule(delay, () => callback(...args));
  };
  spyOn(globalThis, "setTimeout").mockImplementation(
    Object.assign(scheduleTimeout, { __promisify__: setTimeout.__promisify__ }) as typeof setTimeout,
  );
  spyOn(globalThis, "clearTimeout").mockImplementation((id) => {
    timers.delete(Number(id));
  });
  spyOn(Bun, "sleep").mockImplementation(
    (duration) =>
      new Promise<void>((resolve) => {
        schedule(typeof duration === "number" ? duration : duration.getTime() - now, resolve);
      }),
  );

  return async (ms: number) => {
    const target = now + ms;
    await nextTurn();
    for (;;) {
      const earliest = [...timers].sort(([, left], [, right]) => left.at - right.at)[0];
      if (!earliest || earliest[1].at > target) break;
      const [id, timer] = earliest;
      timers.delete(id);
      now = timer.at;
      timer.run();
      await nextTurn();
    }
    now = target;
  };
}

/** Hold one fetch open until headers are sent, then feed frames or errors through its byte stream. */
function controlledRequest() {
  const headers = Promise.withResolvers<Response>();
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
  });
  const open = (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const signal = init?.signal;
    signal?.addEventListener(
      "abort",
      () => {
        headers.reject(signal.reason);
        stream.error(signal.reason);
      },
      { once: true },
    );
    return headers.promise;
  };
  const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(open, { preconnect: fetch.preconnect }),
  );
  return {
    fetch: fetchMock,
    signal: () => fetchMock.mock.calls[0][1]?.signal,
    accept: () => headers.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } })),
    frame(id: string, event: string, data: Record<string, unknown>) {
      const raw = `id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}`;
      stream.enqueue(new TextEncoder().encode(raw + "\n\n"));
      return { id, event, data, raw };
    },
    error: (error: Error) => stream.error(error),
  };
}

/** Observe promise state at an explicit clock or stream checkpoint. */
function observe<T>(promise: Promise<T>) {
  let result: { state: "pending" } | { state: "resolved"; value: T } | { state: "rejected"; error: unknown } =
    { state: "pending" };
  void promise.then(
    (value) => {
      result = { state: "resolved", value };
    },
    (error: unknown) => {
      result = { state: "rejected", error };
    },
  );
  return () => result;
}

test.each([
  { override: undefined, deadline: 8000 },
  { override: 2000, deadline: 2000 },
  { override: 10_000, deadline: 10_000 },
])("S01 aborts an unresolved fetch at $deadline ms", async ({ override, deadline }) => {
  const advance = controlledClock();
  const request = controlledRequest();
  const opening = observe(
    override === undefined
      ? subscribe(server, "example")
      : subscribe(server, "example", undefined, undefined, override),
  );
  await advance(deadline - 1);
  const signal = request.signal();
  expect(signal?.aborted).toBe(false);
  expect(opening()).toEqual({ state: "pending" });
  await advance(1);
  expect(request.fetch).toHaveBeenCalledTimes(1);
  expect(signal?.aborted).toBe(true);
  expect(opening()).toEqual({ state: "rejected", error: signal?.reason });
});

test("S01 retains legacy URL and resume arguments and clears the opening deadline", async () => {
  const advance = controlledClock();
  const request = controlledRequest();
  const opening = subscribe(server, "example & scope", "7:resume", "task & scope");
  const [[url, init]] = request.fetch.mock.calls;
  expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
    instance: "example & scope",
    task: "task & scope",
  });
  expect(new Headers(init?.headers).get("Last-Event-ID")).toBe("7:resume");
  request.accept();
  const subscription = await opening;
  await advance(8000);
  expect(request.signal()?.aborted).toBe(false);
  const expected = request.frame("8", "update", { revision: 8 });
  await advance(0);
  expect(await subscription.next("update")).toEqual(expected);

  const ended = observe(subscription.ended);
  expect(ended()).toEqual({ state: "pending" });
  await subscription.close();
  expect(request.signal()?.aborted).toBe(true);
  expect(ended()).toEqual({ state: "resolved", value: undefined });
});

test("S01 omits the instance query for a global subscription", async () => {
  const request = controlledRequest();
  const opening = subscribe(server, null);
  const [[url, init]] = request.fetch.mock.calls;
  expect(new URL(String(url)).searchParams.has("instance")).toBe(false);
  expect(new Headers(init?.headers).has("Last-Event-ID")).toBe(false);
  request.accept();
  const subscription = await opening;
  await subscription.close();
});

test("S02 keeps raw frames, filters in order and checks each matching ID", async () => {
  const request = controlledRequest();
  const opening = subscribe(server, "example");
  request.accept();
  const subscription = await opening;
  try {
    request.frame("1", "notice", { eligible: true });
    request.frame("2", "update", { eligible: false });
    const first = request.frame("3", "update", { eligible: true });
    const second = request.frame("4", "update", { eligible: true });
    request.frame("", "update", { eligible: true });
    await nextTurn();
    const eligible = (data: Record<string, unknown>) => data.eligible === true;
    expect(await subscription.next("update", eligible)).toEqual(first);
    expect(await subscription.next("update", eligible)).toEqual(second);
    await expect(subscription.next("update", eligible)).rejects.toThrow(/truthy/i);
  } finally {
    await subscription.close();
  }
});

test("S02 gives each frame wait an independent deadline and accepts frames after 3500 ms", async () => {
  const advance = controlledClock();
  const request = controlledRequest();
  const opening = subscribe(server, "example", undefined, undefined, 7000);
  await advance(6000);
  request.accept();
  const subscription = await opening;
  try {
    const later = observe(subscription.next("update"));
    await advance(4500);
    expect(later()).toEqual({ state: "pending" });
    const first = request.frame("1", "update", { revision: 1 });
    await advance(100);
    expect(later()).toEqual({ state: "resolved", value: first });

    const expectTimeout = async (budget: number, override?: number) => {
      const waiting = observe(
        override === undefined
          ? subscription.next("missing")
          : subscription.next("missing", undefined, override),
      );
      await advance(budget - 1);
      expect(waiting()).toEqual({ state: "pending" });
      // Allow the fixture to observe expiry without depending on its polling interval.
      await advance(100);
      const result = waiting();
      expect(result.state).toBe("rejected");
      if (result.state === "rejected") {
        expect(result.error).toBeInstanceOf(Error);
        expect((result.error as Error).message).toMatch(
          /Timed out waiting for example missing.*Received topics: update/,
        );
      }
    };
    await expectTimeout(8000);
    await expectTimeout(2000, 2000);
    await expectTimeout(10_000, 10_000);
    await expectTimeout(8000);

    const afterTimeout = observe(subscription.next("update"));
    const second = request.frame("2", "update", { revision: 2 });
    await advance(100);
    expect(afterTimeout()).toEqual({ state: "resolved", value: second });
  } finally {
    await subscription.close();
  }
});

test("S02 propagates the original stream error even with a matching frame queued", async () => {
  const advance = controlledClock();
  const request = controlledRequest();
  const opening = subscribe(server, "example");
  request.accept();
  const subscription = await opening;
  const waiting = observe(subscription.next("missing"));
  const frame = request.frame("1", "update", { revision: 1 });
  await advance(0);
  expect(subscription.frames).toContainEqual(frame);

  const broken = new Error("fixture stream failed");
  request.error(broken);
  await subscription.ended;
  await advance(100);
  expect(waiting()).toEqual({ state: "rejected", error: broken });
  await expect(subscription.next("update")).rejects.toBe(broken);
  await subscription.close();
});
