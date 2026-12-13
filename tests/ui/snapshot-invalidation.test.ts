import { afterEach, expect, spyOn, test } from "bun:test";
import { SnapshotClient } from "../../ui/src/client";

const instance = "/api/instances/fixture";
const task = `${instance}/tasks/alpha`;
const responses = new Map<string, () => Response | Promise<Response>>();
let client: SnapshotClient;
let restoreFetch: () => void;

function startClient() {
  const fetch = spyOn(globalThis, "fetch");
  fetch.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        const respond = responses.get(String(input));
        if (!respond) throw new Error(`Unexpected fixture request: ${input}`);
        return respond();
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  restoreFetch = () => fetch.mockRestore();
  client = new SnapshotClient();
  return fetch;
}

afterEach(() => {
  client.dispose();
  restoreFetch();
  responses.clear();
});

async function prime(path: string, value: unknown) {
  responses.set(path, () => Response.json(value));
  await client.read(path, 0);
  expect(client.get(path)).toMatchObject({ state: "ready", value });
}

function deny(
  path: string,
  scope: string,
  error: { status: number; code: string; message: string; retryable: boolean },
) {
  const { status, ...body } = error;
  responses.set(path, () =>
    Response.json({ error: body }, { status, headers: { "X-Forge-Error-Scope": scope } }),
  );
}

test("B02 a missing task reported by cost withdraws its mounted detail and cached subresources", async () => {
  startClient();
  const cost = `${task}/cost`;
  const events = `${task}/events?limit=10`;
  const otherTask = `${instance}/tasks/alpha-other`;
  await prime(task, { task: { task_id: "alpha" } });
  await prime(events, "old events");
  await prime(otherTask, { task: { task_id: "alpha-other" } });
  const observations: string[] = [];
  const unsubscribe = client.subscribe(task, () => observations.push(client.get(task).state));
  client.subscribe(cost, () => {});
  const error = {
    status: 404,
    code: "not_found",
    message: "The task was not found in this instance.",
    retryable: false,
  };
  deny(cost, "task", error);
  await client.read(cost, 1);

  expect(observations).toEqual(["failed"]);
  expect(client.get(cost)).toMatchObject({ state: "failed", error });
  expect(client.get(task)).toMatchObject({ state: "failed", error });
  expect(client.get(events).state).toBe("loading");
  expect(client.get(otherTask).state).toBe("ready");
  unsubscribe();
  expect(client.get(task).state).toBe("loading");
});

test("B02 session loss withdraws all query variants and rejects a late transcript response", async () => {
  const fetch = startClient();
  const transcript = `${task}/sessions/session-a/transcript`;
  const raw = `${transcript}?view=raw`;
  const filtered = `${transcript}?view=structured&q=marker`;
  const structured = `${transcript}?view=structured`;
  const otherSession = `${task}/sessions/session-ab/transcript?view=raw`;
  await prime(raw, "raw transcript");
  await prime(filtered, "filtered transcript");
  await prime(structured, "structured transcript");
  await prime(otherSession, "independent transcript");
  client.subscribe(structured, () => {});
  const late = Promise.withResolvers<Response>();
  responses.set(filtered, () => late.promise);
  const pending = client.read(filtered, 1);
  const signal = fetch.mock.lastCall?.[1]?.signal;

  const error = {
    status: 404,
    code: "not_found",
    message: "The requested resource was not found.",
    retryable: false,
  };
  deny(structured, "session", error);
  await client.read(structured, 1);
  expect(client.get(structured)).toMatchObject({ state: "failed", error });
  expect(client.get(raw).state).toBe("loading");
  expect(client.get(filtered).state).toBe("loading");
  expect(client.get(otherSession)).toMatchObject({ state: "ready", value: "independent transcript" });
  expect(signal?.aborted).toBe(true);
  late.resolve(Response.json("late transcript"));
  await pending;
  expect(client.get(filtered).state).toBe("loading");

  client.subscribe(raw, () => {});
  responses.set(raw, () => Promise.reject(new Error("fixture network failure")));
  await client.read(raw, 1);
  expect(client.get(raw)).toMatchObject({ state: "failed", error: { retryable: true } });
});

test("B03 a forbidden file withdraws its preview while the task and other file remain available", async () => {
  startClient();
  const file = `${task}/artifact?scope=spec&path=ssot.md`;
  const otherFile = `${task}/artifact?scope=spec&path=test-spec.md`;
  await prime(task, { task: { task_id: "alpha" } });
  await prime(file, "old file preview");
  await prime(otherFile, "independent file preview");
  client.subscribe(task, () => {});
  const unsubscribe = client.subscribe(file, () => {});

  const error = { status: 403, code: "forbidden", message: "Access is not allowed.", retryable: false };
  deny(file, "resource", error);
  await client.read(file, 1);
  expect(client.get(file)).toMatchObject({ state: "failed", error });
  expect(client.get(task).state).toBe("ready");
  expect(client.get(otherFile)).toMatchObject({ state: "ready", value: "independent file preview" });
  unsubscribe();
  expect(client.get(file).state).toBe("loading");
});
