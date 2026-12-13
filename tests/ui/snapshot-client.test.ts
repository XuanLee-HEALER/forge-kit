import { expect, spyOn, test } from "bun:test";
import { SnapshotClient } from "../../ui/src/client";

test("B01 snapshot client caps successful full-path snapshots and evicts the least recently used", async () => {
  const fetch = spyOn(globalThis, "fetch");
  fetch.mockImplementation(
    Object.assign(async (input: RequestInfo | URL) => Response.json(String(input)), {
      preconnect: globalThis.fetch.preconnect,
    }),
  );
  const client = new SnapshotClient();
  const path = (days: number) => `/api/instances/fixture/cost?days=${days}`;
  try {
    for (let index = 1; index <= 64; index++) await client.read(path(index), 0);
    expect(client.get(path(2))).toMatchObject({ state: "ready", value: path(2) });
    await client.read(path(1), 0);
    await client.read(path(65), 0);
    expect(client.get(path(2))).toEqual({ state: "loading" });
    expect(client.get(path(1))).toMatchObject({ state: "ready", value: path(1) });
    expect(client.get(path(65))).toMatchObject({ state: "ready", value: path(65) });
    expect(fetch).toHaveBeenCalledTimes(66);
  } finally {
    client.dispose();
    fetch.mockRestore();
  }
});

test("B02 snapshot client disposal revokes pending publication, subscriptions and cached content", async () => {
  const base = "/api/instances/fixture";
  const retained = base + "/overview";
  const pending = base + "/cost?days=7";
  const late = Promise.withResolvers<Response>();
  let signal: AbortSignal | null | undefined;
  const fetch = spyOn(globalThis, "fetch");
  fetch.mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === retained) return Response.json("fixture overview");
        signal = init?.signal;
        return late.promise;
      },
      { preconnect: globalThis.fetch.preconnect },
    ),
  );
  const client = new SnapshotClient();
  let notifications = 0;
  try {
    client.subscribe(retained, () => {
      notifications++;
    });
    client.subscribe(pending, () => {
      notifications++;
    });
    await client.read(retained, 0);
    expect(client.get(retained).state).toBe("ready");
    const request = client.read(pending, 0);
    client.dispose();
    expect(signal?.aborted).toBe(true);
    late.resolve(Response.json("discarded"));
    await request;
    await client.read(retained, 1);
    expect(client.get(retained).state).toBe("loading");
    expect(client.get(pending).state).toBe("loading");
    expect(notifications).toBe(1);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    client.dispose();
    fetch.mockRestore();
  }
});
