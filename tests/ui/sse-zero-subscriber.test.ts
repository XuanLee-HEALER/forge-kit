import { expect, spyOn, test } from "bun:test";
import { ReadModel } from "../../src/ui/read-model/model";
import { httpFixture, openTask } from "./http-fixture";
import { externalWriter } from "./sse-fixture";

test("C03 first task stream retains cross-task milestones after HTTP open during ledger initialization", async () => {
  const f = httpFixture();
  const barrier = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let initialReadHeld = false;
  const run = ReadModel.prototype.run;
  const intercept = spyOn(ReadModel.prototype, "run").mockImplementation(async function (
    this: ReadModel,
    bound,
    resource,
    params,
  ) {
    // Block before the first background ledger SELECT, without replacing its result.
    if (resource === "notices" && !initialReadHeld) {
      initialReadHeld = true;
      entered.resolve();
      await barrier.promise;
    }
    return run.call(this, bound, resource, params);
  } as typeof run);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const alpha = f.workspace("alpha");
    alpha.ledger!.db.run("PRAGMA journal_mode=WAL");
    openTask(alpha.ledger!, "first-task");
    openTask(alpha.ledger!, "other-task");
    f.registry();
    const server = f.start();
    // This is the sole subscription, with no previous instance observer or resume cursor.
    const opening = fetch(`http://127.0.0.1:${server.port}/api/events?instance=alpha&task=first-task`, {
      signal: controller.signal,
      proxy: "",
    });
    void opening.catch(() => {}); // Cleanup may abort before the response is awaited.
    await Promise.race([
      entered.promise,
      Bun.sleep(3000).then(() => {
        if (!initialReadHeld) throw new Error("Initial ledger read did not start");
      }),
    ]);
    expect(initialReadHeld).toBe(true);
    // Keep the SELECT blocked through a heartbeat interval. HTTP open is the browser's
    // initial revalidation point, so any commit after that point must be observable.
    const alreadyOpen = await Promise.race([opening.then(() => true), Bun.sleep(1200).then(() => false)]);
    const commit = (key: string) =>
      externalWriter(
        f,
        alpha.path,
        "ledger.recordDecision({task_id:'other-task', key:args[0], summary:args[0]});",
        [key],
      );
    commit("during-initial-read");
    barrier.resolve();
    const response = await opening;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toMatch(/^text\/event-stream/);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let remainder = "";
    const next = async () => {
      while (!remainder.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE ended while waiting for a frame");
        remainder += decoder.decode(chunk.value, { stream: true });
      }
      const delimiter = remainder.indexOf("\n\n");
      const frame = remainder.slice(0, delimiter);
      remainder = remainder.slice(delimiter + 2);
      return frame;
    };
    try {
      expect(await next()).toBe(": connected");
      // Always prove subsequent writes are observed. An early open must also deliver
      // the milestone committed while the initial SELECT was still blocked.
      const expected = alreadyOpen ? [2, 3] : [3];
      const observed: number[] = [];
      const ids: string[] = [];
      let initialSnapshot = false;
      while (!observed.includes(3)) {
        const frame = await next();
        if (!initialSnapshot && frame.includes("event: snapshot.required\n")) {
          initialSnapshot = true;
          commit("after-connected");
        }
        if (!frame.includes("event: ledger.milestone\n")) continue;
        const fields = frame.split("\n");
        const payload = JSON.parse(fields.find((line) => line.startsWith("data: "))!.slice(6));
        if (payload.task_id !== "other-task") continue;
        expect(payload).toMatchObject({ instance_id: "alpha", event_type: "DECISION_LOCKED" });
        expect(frame).toMatch(/^id: \S+/m);
        observed.push(payload.seq);
        ids.push(fields.find((line) => line.startsWith("id: "))!);
      }
      // A pre-open event may also be delivered. Every post-open milestone is mandatory.
      expect(observed.filter((seq) => expected.includes(seq))).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
    } finally {
      await reader.cancel();
    }
  } finally {
    barrier.resolve();
    clearTimeout(timeout);
    controller.abort();
    await f.close();
    intercept.mockRestore();
  }
}, 12_000);
