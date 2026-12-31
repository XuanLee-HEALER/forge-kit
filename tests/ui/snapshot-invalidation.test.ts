import { afterEach, expect, spyOn, test } from "bun:test";
import { SnapshotClient } from "../../ui/src/client";
import type { EvidenceHistory, TaskDetail } from "../../ui/src/contracts";

const instance = "/api/instances/fixture";
const task = `${instance}/tasks/alpha`;
const responses = new Map<string, () => Response | Promise<Response>>();
let client: SnapshotClient;
let restoreFetch: () => void;

function startClient(scope?: ConstructorParameters<typeof SnapshotClient>[0]) {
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
  client = new SnapshotClient(scope);
  return fetch;
}

afterEach(() => {
  client.dispose();
  restoreFetch();
  responses.clear();
});

async function prime(path: string, value: unknown, binding?: string) {
  responses.set(path, () =>
    Response.json(value, { headers: binding ? { "X-Forge-Binding": binding } : undefined }),
  );
  await client.read(path, 0);
  expect(client.get(path)).toMatchObject({ state: "ready", value });
}

function detailValue(taskId: string): TaskDetail {
  const history: EvidenceHistory = {
    state: "none",
    pass_count: 0,
    latest_pass: null,
    latest_failure: null,
    reason: "no_evidence",
  };
  return {
    task: {
      task_id: taskId,
      title: taskId,
      status: "OPEN",
      endpoint: "local",
      parent_task_id: null,
      verification_depth: "targeted",
      open_blockers: 0,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      closed_at: null,
    },
    parent: null,
    children: [],
    task_repos: [],
    evidence_summary: { overall: history, review: history, verify: history, fat: history },
    attachment_evidence: [],
    readiness: null,
    spec: null,
    assumptions: null,
    tech_stack: null,
    stages: [],
    reviews: [],
    verification: [],
    delivery: [],
    approvals: [],
    milestones: [],
  };
}

function deny(
  path: string,
  scope: string | undefined,
  error: { status: number; code: string; message: string; retryable: boolean },
) {
  const { status, ...body } = error;
  responses.set(path, () =>
    Response.json({ error: body }, { status, headers: scope ? { "X-Forge-Error-Scope": scope } : undefined }),
  );
}

test("B02 a missing task reported by cost withdraws its mounted detail and cached subresources", async () => {
  startClient();
  const cost = `${task}/cost`;
  const events = `${task}/events?limit=10`;
  const otherTask = `${instance}/tasks/alpha-other`;
  await prime(task, detailValue("alpha"));
  await prime(events, "old events");
  await prime(otherTask, detailValue("alpha-other"));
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
  await prime(task, detailValue("alpha"));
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

test("B04 task retry restores media after a transient instance failure with the same binding", async () => {
  const binding = "fixture-binding";
  const root = "/fixture";
  const fetch = startClient({ instanceId: "fixture", root, binding, refreshRegistry() {} });
  const overview = `${instance}/overview`;
  const query = "?scope=spec&path=picture.png";
  const metadata = `${task}/artifact${query}`;
  const media = `${task}/artifact-media${query}`;
  const signal = new AbortController().signal;
  const image = {
    scope: "spec",
    path: "picture.png",
    kind: "image",
    mime_type: "image/png",
    size_bytes: 8,
  };
  await prime(overview, { instance: { id: "fixture", root } }, binding);
  await prime(task, detailValue("alpha"), binding);
  await prime(metadata, image, binding);
  client.subscribe(task, () => {});
  const unmountMetadata = client.subscribe(metadata, () => {});
  const stale = Promise.withResolvers<Response>();
  responses.set(media, () => stale.promise);
  const pending = client.readMedia(media, metadata, signal);
  const failure = {
    status: 503,
    code: "instance_offline",
    message: "The instance root cannot be verified. Check it locally and retry.",
    retryable: true,
  };
  deny(media, undefined, failure);
  expect(await client.readMedia(media, metadata, signal)).toMatchObject({ state: "failed", error: failure });
  expect(client.get(task)).toMatchObject({ state: "failed", invalidated: true });
  expect(client.get(metadata)).toMatchObject({ state: "failed", invalidated: true });
  expect(client.bindingState.valid).toBe(false);
  unmountMetadata();

  client.retry(task, 1);
  await client.read(task, 1);
  expect(client.get(task)).toMatchObject({ state: "ready", binding });
  client.subscribe(metadata, () => {});
  await client.read(metadata, 1);
  expect(client.get(metadata)).toMatchObject({ state: "ready", binding, value: image });
  const pngHeader = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const mediaResponse = (responseBinding: string) =>
    new Response(pngHeader, {
      headers: { "Content-Type": image.mime_type, "X-Forge-Binding": responseBinding },
    });
  responses.set(media, () => mediaResponse(binding));
  const recovered = await client.readMedia(media, metadata, signal);
  expect(recovered.state).toBe("ready");
  if (recovered.state === "ready")
    expect(new Uint8Array(await recovered.value.arrayBuffer())).toEqual(pngHeader);
  expect(fetch.mock.calls.filter(([path]) => path === media)).toHaveLength(3);

  stale.resolve(mediaResponse(binding));
  expect(await pending).toEqual({ state: "loading" });

  const recoveredVersion = client.bindingState.version;
  responses.set(media, () => mediaResponse("obsolete-fixture-binding"));
  expect(await client.readMedia(media, metadata, signal)).toMatchObject({ state: "failed" });
  expect(client.bindingState).toEqual({ version: recoveredVersion + 1, valid: false });
  expect(client.get(metadata)).toMatchObject({ state: "failed", invalidated: true });
});

const freshness = { stale: true, refreshing: true, refreshed_at: null };
const workflowValue = (taskId: string) => ({
  task: { task_id: taskId, title: taskId, status: "OPEN", endpoint: "local", parent_task_id: null },
  parent: null,
  children: null,
  task_repos: null,
  readiness: null,
  spec: null,
  phase: null,
  review: null,
  verify: null,
  ship: null,
  gaps: null,
  freshness,
});
const workspaceValue = (root: string) => ({
  instance: {
    id: "fixture",
    name: "fixture",
    root,
    online: true,
    active_task_count: null,
    kit_version: null,
    unavailable_reason: null,
  },
  health: {
    status: "unknown",
    issue_count: null,
    hygiene_count: null,
    hooks_trusted: null,
    hooks_total: null,
    top_issue: null,
    runs_bytes: null,
  },
  blueprint: null,
  attention: null,
  active_tasks: null,
  archived_count: null,
  freshness,
});

for (const endpoint of ["overview", "workspace"]) {
  test(`T08 ${endpoint} identity mismatch withdraws the entire instance snapshot`, async () => {
    const binding = "fixture-binding";
    const root = "/fixture";
    startClient({
      instanceId: "fixture",
      root,
      binding,
      refreshRegistry() {},
    });
    const path = `${instance}/${endpoint}`;
    const workflow = `${task}/workflow`;
    await prime(path, workspaceValue(root), binding);
    await prime(workflow, workflowValue("alpha"), binding);
    client.subscribe(path, () => {});
    client.subscribe(workflow, () => {});
    responses.set(path, () =>
      Response.json(workspaceValue("/another-fixture"), { headers: { "X-Forge-Binding": binding } }),
    );
    await client.read(path, 1);
    expect(client.get(path)).toMatchObject({ state: "failed", invalidated: true });
    expect(client.get(workflow)).toMatchObject({ state: "failed", invalidated: true });
    expect(client.bindingState.valid).toBe(false);
  });
}

test("T08 a workflow identity mismatch withdraws its dependent evidence without disturbing another task", async () => {
  const binding = "fixture-binding";
  startClient({ instanceId: "fixture", root: "/fixture", binding, refreshRegistry() {} });
  const workflow = `${task}/workflow`;
  const evidence = `${task}/artifact?scope=spec&path=ssot.md`;
  const independent = `${instance}/tasks/beta/workflow`;
  await prime(workflow, workflowValue("alpha"), binding);
  await prime(evidence, "old evidence", binding);
  await prime(independent, workflowValue("beta"), binding);
  client.subscribe(workflow, () => {});
  client.subscribe(evidence, () => {});
  const late = Promise.withResolvers<Response>();
  responses.set(evidence, () => late.promise);
  const request = client.read(evidence, 1);
  responses.set(workflow, () =>
    Response.json(workflowValue("beta"), { headers: { "X-Forge-Binding": binding } }),
  );
  await client.read(workflow, 1);
  expect(client.get(workflow)).toMatchObject({ state: "failed", invalidated: true });
  expect(client.get(evidence)).toMatchObject({ state: "failed", invalidated: true });
  late.resolve(Response.json("late evidence", { headers: { "X-Forge-Binding": binding } }));
  await request;
  expect(client.get(evidence)).toMatchObject({ state: "failed", invalidated: true });
  expect(client.get(independent)).toMatchObject({ state: "ready", value: workflowValue("beta") });
  expect(client.bindingState.valid).toBe(true);
});

test("T08 coalesces completions for two home rows behind one in-flight response", async () => {
  const fetch = startClient();
  const path = "/api/home";
  const home = (alphaStale: boolean) => ({
    instances: ["alpha", "beta"].map((id) => ({
      ...workspaceValue(`/fixture/${id}`).instance,
      id,
      binding: id,
      health: workspaceValue(`/fixture/${id}`).health,
      active_tasks: null,
      archived_count: null,
      attention_count: null,
      freshness:
        id === "alpha" && alphaStale
          ? freshness
          : {
              stale: false,
              refreshing: false,
              refreshed_at: "2026-01-01T00:00:00.000Z",
            },
    })),
  });
  const response = (stale: boolean) =>
    Response.json(home(stale), { headers: { "X-Forge-Binding": "alpha,beta" } });
  const initial = Promise.withResolvers<Response>();
  responses.set(path, () => initial.promise);
  const reading = client.read(path, 0);
  const time = "2026-01-01T00:00:00.000Z";
  const pendingA = client.complete(path, 1, () => false, time, "alpha");
  const pendingAB = client.complete(path, 2, () => true, time, "beta", [
    { revision: 1, instanceId: "alpha", refreshedAt: time },
    { revision: 2, instanceId: "beta", refreshedAt: time },
  ]);
  responses.set(path, () => response(false));
  initial.resolve(response(true));
  await Promise.all([reading, pendingA, pendingAB]);
  expect(client.get(path)).toMatchObject({ state: "ready", value: home(false) });
  expect(fetch.mock.calls.filter(([requested]) => requested === path)).toHaveLength(2);
});
