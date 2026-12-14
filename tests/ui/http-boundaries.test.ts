import { expect, test } from "bun:test";
import { readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Overview, TaskDetail } from "../../ui/src/contracts";
import { fixturePage, httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";

test("H01 / T10 enforces loopback, method, instance scope and redaction on the task routes", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const bravo = f.workspace("bravo");
    const privateTitle = "PRIVATE_OTHER_INSTANCE_TASK";
    const visible = "Visible local fixture";
    const secret = "SYNTHETIC_TASK_ROUTE_TOKEN";
    const responseCanaries = [visible, secret, privateTitle, alpha.path, bravo.path];
    openTask(alpha.ledger!, "alpha-task", `${visible} API_TOKEN=${secret}`);
    openTask(bravo.ledger!, "bravo-task", privateTitle);
    f.registry();
    for (const host of ["0.0.0.0", "::", "192.0.2.9"]) {
      expect(() => f.start({ host })).toThrow(/127\.0\.0\.1/);
    }
    const server = f.start();
    expect(server.hostname).toBe("127.0.0.1");
    const port = server.port!;
    for (const alias of ["127.0.0.1", "localhost", "forge.localhost"]) {
      const host = `${alias}:${port}`;
      for (const origin of [undefined, `http://${host}`]) {
        const resource = await f.exchange(server, "/", { host, origin });
        expect(resource.status).toBe(200);
        expect(resource.body).toBe(fixturePage);
        const health = await f.exchange(server, "/api/health", { host, origin });
        expect(health.status).toBe(200);
        expect(JSON.parse(health.body)).toMatchObject({ host: "127.0.0.1", port, pid: process.pid });
      }
    }

    const overviewPath = `${instancePath("alpha")}/overview`;
    const detailPath = taskPath("alpha", "alpha-task");
    const overview = await f.json<Overview>(server, overviewPath);
    const detail = await f.json<TaskDetail>(server, detailPath);
    const safeTitle = `${visible} API_TOKEN=***`;
    expect(overview.active_tasks).toEqual([
      expect.objectContaining({ task_id: "alpha-task", title: safeTitle }),
    ]);
    expect(detail.task.title).toBe(safeTitle);
    for (const result of [overview, detail]) {
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(privateTitle);
    }
    expect((await f.json<TaskDetail>(server, taskPath("bravo", "bravo-task"))).task.title).toBe(privateTitle);
    const deniedTask = await f.exchange(server, taskPath("alpha", "bravo-task"));
    expect(deniedTask.status).toBe(404);
    expect(deniedTask.body).not.toContain(privateTitle);
    expect(deniedTask.body).not.toContain(bravo.path);

    for (const path of [
      "/app.js",
      "/api/health",
      "/api/events",
      "/w/demo/tasks/demo-task",
      overviewPath,
      detailPath,
    ]) {
      for (const headers of [
        { host: `attacker.invalid:${port}` },
        { host: `127.0.0.1:${port === 9 ? 10 : 9}` },
        { host: `localhost.attacker.invalid:${port}` },
        { origin: "null" },
        { origin: `http://attacker.invalid:${port}` },
        { origin: `http://localhost:${port}` },
        { origin: "http://127.0.0.1:9" },
        { origin: `https://127.0.0.1:${port}` },
      ]) {
        const denied = await f.exchange(server, path, headers);
        expect(denied.status, JSON.stringify({ path, headers })).toBe(403);
        expect(denied.headers["content-type"]).toMatch(/^application\/json/);
        expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
        expect(denied.body).not.toMatch(/fixtureJS|Fixture Observatory|active_sse_clients|event:|data:/);
        for (const value of responseCanaries) expect(denied.body).not.toContain(value);
      }
      for (const method of ["HEAD", "OPTIONS", "POST"]) {
        const denied = await f.exchange(server, path, { method, origin: `http://127.0.0.1:${port}` });
        expect(denied.status, `${method} ${path}`).toBe(405);
        expect(denied.headers.allow).toBe("GET");
        for (const value of responseCanaries) expect(denied.body).not.toContain(value);
      }
    }
    const empty = f.workspace("empty", { missing: true });
    f.registry();
    for (const [path, status] of [
      ["/api/events?instance=%gg", 400],
      ["/api/health?extra=1", 400],
      ["/api/health", 403],
      ["/api/instances/unknown/overview", 404],
      ["/api/events?instance=unknown", 404],
      ["/api/instances/empty/overview", 503],
    ] as const) {
      const result = await f.exchange(server, path, status === 403 ? { origin: "null" } : {});
      expect(result.status, path).toBe(status);
      expect(result.headers["content-type"]).toMatch(/^application\/json/);
      expect(JSON.parse(result.body)).toEqual({
        error: { code: expect.any(String), message: expect.any(String), retryable: status === 503 },
      });
      expect(result.body).not.toContain(empty.path);
    }
  } finally {
    await f.close();
  }
});

test("H03 confines every artifact lookup to the selected instance, task and scope", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const b = f.workspace("bravo");
    openTask(a.ledger!, "alpha-task");
    openTask(a.ledger!, "alpha-empty");
    openTask(b.ledger!, "bravo-task");
    // Keep the empty task fixture's artifact directories absent after open generates its cache.
    const emptyRun = join(a.path, ".workbench/runs/alpha-empty");
    unlinkSync(join(emptyRun, "memory.md"));
    rmdirSync(emptyRun);
    const spec = join(a.path, ".workbench/specs/alpha-task");
    const run = join(a.path, ".workbench/runs/alpha-task");
    const other = join(b.path, ".workbench/specs/bravo-task");
    const foreignName = "foreign-evidence-82.txt";
    const foreignContent = "FOREIGN_ROOT_PRIVATE_SENTINEL";
    writeFixtureFile(join(spec, "deep/safe.md"), "# Selected specification");
    writeFixtureFile(join(run, "session.log"), "Selected run log");
    writeFixtureFile(join(other, foreignName), foreignContent);
    symlinkSync(other, join(spec, "escaped-directory"));
    symlinkSync(join(other, foreignName), join(spec, "escaped-file.md"));
    writeFixtureFile(join(run, "binary.dat"), Uint8Array.of(0, 2, 5, 255));
    f.registry();
    const server = f.start();
    const task = taskPath("alpha", "alpha-task");
    const artifact = (scope: string, path: string) =>
      `${task}/artifact?${new URLSearchParams({ scope, path })}`;

    expect(await f.json(server, `${task}/artifacts`)).toEqual({
      spec: [
        {
          path: "deep",
          name: "deep",
          kind: "directory",
          children: [{ path: "deep/safe.md", name: "safe.md", kind: "file" }],
        },
      ],
      run: ["binary.dat", "memory.md", "session.log"].map((path) => ({ path, name: path, kind: "file" })),
    });
    expect(await f.json(server, `${taskPath("alpha", "alpha-empty")}/artifacts`)).toEqual({
      spec: [],
      run: [],
    });
    expect(await f.json(server, artifact("spec", "deep/safe.md"))).toMatchObject({
      scope: "spec",
      path: "deep/safe.md",
      text: "# Selected specification",
      truncated: false,
    });
    expect(await f.json(server, artifact("run", "session.log"))).toMatchObject({ text: "Selected run log" });
    expect(await f.json(server, artifact("run", "memory.md"))).toMatchObject({
      scope: "run",
      path: "memory.md",
      text: expect.stringContaining("# Task alpha-task · OPEN\n"),
      truncated: false,
    });
    for (const [path, expected] of [
      [`${taskPath("alpha", "bravo-task")}/artifacts`, 404],
      [`${taskPath("unknown", "bravo-task")}/artifacts`, 404],
      [`${taskPath("al%2Fpha", "alpha-task")}/artifacts`, 400],
      [`${taskPath("alpha", "a%2Fb")}/artifacts`, 400],
      [`${taskPath("alpha", "%252e%252e")}/artifacts`, 400],
      [artifact("spec", join(other, foreignName)), 403],
      [artifact("spec", `../bravo-task/${foreignName}`), 403],
      [artifact("spec", `%2e%2e%2fbravo-task%2f${foreignName}`), 403],
      [artifact("spec", `escaped-directory/${foreignName}`), 403],
      [artifact("spec", "escaped-file.md"), 403],
      [artifact("git", foreignName), 400],
      [artifact("run", "binary.dat"), 400],
      [`/.workbench/specs/bravo-task/${foreignName}`, 404],
      [`/w/alpha/tasks/alpha-task/${foreignName}`, 404],
    ] as const) {
      const result = await f.exchange(server, path);
      expect(result.status, path).toBe(expected);
      expect(result.body).not.toContain(foreignName);
      expect(result.body).not.toContain(foreignContent);
      expect(result.body).not.toContain(fixturePage);
      expect(JSON.parse(result.body)).not.toHaveProperty("text");
    }
  } finally {
    await f.close();
  }
});

test("H04 redacts file, truncated edge, event payload and diagnostic text", async () => {
  const f = httpFixture();
  try {
    const a = f.workspace("alpha");
    const { task } = openTask(a.ledger!, "alpha-task");
    const decisionSecret = "DECISION_LEAK_NOT_ALLOWED";
    a.ledger!.recordDecision({
      task_id: task.task_id,
      key: "Fixture details",
      summary: `API_TOKEN=${decisionSecret}`,
    });
    const run = join(a.path, ".workbench/runs/alpha-task");
    const fileSecret = "FILE_LEAK_NOT_ALLOWED";
    const boundarySecret = "EDGE_SECRET_EXPOSED_IF_TRUNCATED_BEFORE_REDACTION";
    const header = "record\n".repeat(37440);
    const fileBody =
      header + "x".repeat(256 * 1024 - header.length - 23) + `\nAPI_TOKEN=${boundarySecret}\ntrailing text\n`;
    const large = join(run, "large.log");
    writeFixtureFile(large, fileBody);
    writeFixtureFile(join(run, "plain.log"), `visible fixture\npassword=${fileSecret}\n`);
    f.registry();
    const server = f.start();
    const url = taskPath("alpha", task.task_id);
    const small = await f.json<{ text: string; truncated: boolean }>(
      server,
      `${url}/artifact?scope=run&path=plain.log`,
    );
    expect(small).toEqual(
      expect.objectContaining({ text: "visible fixture\npassword=***\n", truncated: false }),
    );
    expect(small.text).not.toContain(fileSecret);
    const big = await f.json<{ text: string; truncated: boolean }>(
      server,
      `${url}/artifact?scope=run&path=large.log`,
    );
    expect(big.truncated).toBe(true);
    expect(big.text).toStartWith("record\n");
    expect(Buffer.byteLength(big.text)).toBeLessThanOrEqual(256 * 1024);
    expect(big.text).not.toContain("EDGE_SECRET");
    expect(readFileSync(large, "utf8")).toBe(fileBody);
    const events = await f.exchange(server, `${url}/events`);
    expect(events.status).toBe(200);
    expect(events.body).toContain("Fixture details");
    expect(events.body).not.toContain(decisionSecret);
    const errorSecret = "ghp_abcdefghijklmnopqrstuv1234567890";
    const error = await f.exchange(server, `${url}/events?q=${encodeURIComponent(`"${errorSecret}`)}`);
    expect(error.status).toBe(400);
    expect(error.body).toMatch(/search|parameters/i);
    expect(error.body).not.toContain(errorSecret);
    expect(error.body).not.toMatch(/\bat\s+\S+\s*\(|SQLiteError|\.ts:\d+:\d+/);
  } finally {
    await f.close();
  }
});
