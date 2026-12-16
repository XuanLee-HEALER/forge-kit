import { expect, test } from "bun:test";
import { readFileSync, renameSync, rmdirSync, symlinkSync, truncateSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { httpFixture, instancePath, openTask, taskPath, writeFixtureFile } from "./http-fixture";
import { noMarkers, sessionFixture } from "./session-fixture";

// Valid 1 × 1 images generated from a solid color. Fixtures need no codecs or tools at test time.
const formats = [
  [
    "one.PNG",
    "image/png",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQMAAAAl21bKAAAAA1BMVEXbWCRox9SGAAAACklEQVQI12NgAAAAAgAB4iG8MwAAAABJRU5ErkJggg==",
  ],
  [
    "one.JpG",
    "image/jpeg",
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAABf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAI/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AMH8u3//Z",
  ],
  [
    "one.WebP",
    "image/webp",
    "UklGRjoAAABXRUJQVlA4IC4AAADwAQCdASoBAAEAAgA0JaACdLoB+AAEyAAA/su3/8wSN1X8Nv/qDPkGfIM/TwAA",
  ],
  ["one.gif", "image/gif", "R0lGODlhAQABAPAAANtYJAAAACH5BAAAAAAALAAAAAABAAEAAAICRAEAOw=="],
  [
    "one.AvIf",
    "image/avif",
    "AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACYAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAEAAAABAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAAubWRhdBIACghYAAa0BDQbhDIYGUeHhiGJpppmgAAAkD+bC2y5t3rjhCog",
  ],
  [
    "one.bmp",
    "image/bmp",
    "Qk2OAAAAAAAAAIoAAAB8AAAAAQAAAAEAAAABABgAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAD/AAD/AAD/AAAAAAAA/0JHUnOPwvUoUbgeFR6F6wEzMzMTZmZmJmZmZgaZmZkJPQrXAyhcjzIAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAJFjbAA==",
  ],
  [
    "one.ico",
    "image/x-icon",
    "AAABAAEAAQEAAAEAIAAwAAAAFgAAACgAAAABAAAAAgAAAAEAIAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAkWNv/AAAAAA==",
  ],
] as const;
const [pngName, pngType, pngSample] = formats[0];
const png = Buffer.from(pngSample, "base64");
const pngMarker = "ALPHA_ARTIFACT_BYTES";
const foreignMarker = "OTHER_ARTIFACT_BYTES";
const endpoints = ["artifact", "artifact-media"] as const;
const maxImageBytes = 10 * 1024 * 1024;
const maxTextBytes = 256 * 1024;
const taskId = "artifact-task";
const task = taskPath("alpha", taskId);
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>SVG_FIXTURE_SCRIPT()</script></svg>';

function query(scope: string, path: string) {
  return new URLSearchParams({ scope, path }).toString();
}

function artifactRoute(endpoint: (typeof endpoints)[number], scope: string, path: string, base = task) {
  return `${base}/${endpoint}?${query(scope, path)}`;
}

type Fixture = ReturnType<typeof httpFixture> | ReturnType<typeof sessionFixture>;
type Reply = Awaited<ReturnType<Fixture["exchange"]>>;

function rejection(
  response: Reply,
  status: number,
  code: string,
  scope: "resource" | "instance" | "task" | undefined,
  markers: string[],
) {
  expect(response.status).toBe(status);
  expect(response.headers["content-type"]).toMatch(/^application\/json/);
  expect(response.headers["x-forge-error-scope"]).toBe(scope);
  expect(JSON.parse(response.body)).toEqual({
    error: { code, message: expect.any(String), retryable: false },
  });
  noMarkers(response.body, [pngMarker, foreignMarker, "SVG_FIXTURE_SCRIPT", ...markers]);
}

/** Compare media at the real HTTP boundary without decoding the body as text. */
async function media(port: number, route: string, bytes: Uint8Array, mime: string, binding: string) {
  const origin = `http://127.0.0.1:${port}`;
  const response = await fetch(origin + route, { headers: { Origin: origin }, proxy: "" });
  expect(response.status, route).toBe(200);
  expect(response.headers.get("content-type")).toBe(mime);
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-forge-binding")).toBe(binding);
  expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(true);
}

const metadata = (scope: string, path: string, mime_type: string, size_bytes: number) => ({
  scope,
  path,
  kind: "image",
  mime_type,
  size_bytes,
});

function imageWorkspace(f: Fixture, scope: "specs" | "runs" = "specs") {
  const workspace = f.workspace("alpha");
  openTask(workspace.ledger!, taskId);
  return { ...workspace, artifactRoot: join(workspace.path, ".workbench", scope, taskId) };
}

test("A01 independently binds both artifact reads to the declared instance, task, and safe tree", async () => {
  const f = httpFixture();
  try {
    const alpha = imageWorkspace(f);
    const bravo = f.workspace("bravo");
    openTask(bravo.ledger!, "foreign-task");
    openTask(bravo.ledger!, taskId, "Bravo artifact task");
    openTask(alpha.ledger!, "empty-task");
    // Keep the empty task fixture's artifact directories absent after open generates its cache.
    const emptyRun = join(alpha.path, ".workbench/runs/empty-task");
    unlinkSync(join(emptyRun, "memory.md"));
    rmdirSync(emptyRun);
    const foreignDir = join(bravo.path, ".workbench/specs/foreign-task");
    const foreign = join(foreignDir, pngName);
    const run = join(alpha.path, ".workbench/runs", taskId);
    const allowed = `nested/${pngName}`;
    const allowedFile = join(alpha.artifactRoot, allowed);
    const bytes = Buffer.concat([png, Buffer.from(pngMarker)]);
    writeFixtureFile(allowedFile, bytes);
    writeFixtureFile(join(run, pngName), png);
    writeFixtureFile(foreign, Buffer.concat([png, Buffer.from(foreignMarker)]));
    symlinkSync(foreignDir, join(alpha.artifactRoot, "outside-dir"));
    symlinkSync(foreign, join(alpha.artifactRoot, "outside-file.png"));
    const fifo = join(alpha.artifactRoot, "special.png");
    expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
    f.registry();
    const server = f.start();
    const origin = `http://127.0.0.1:${server.port}`;
    const binding = (await f.exchange(server, `${instancePath("alpha")}/overview`)).headers[
      "x-forge-binding"
    ];
    expect(binding).toEqual(expect.any(String));

    // Both routes work on a directly selected file before the tree has been requested.
    expect(await f.json(server, artifactRoute("artifact", "spec", allowed))).toEqual(
      metadata("spec", allowed, pngType, bytes.length),
    );
    await media(
      server.port!,
      artifactRoute("artifact-media", "spec", allowed),
      bytes,
      pngType,
      String(binding),
    );
    expect(await f.json(server, `${task}/artifacts`)).toEqual({
      spec: [
        {
          path: "nested",
          name: "nested",
          kind: "directory",
          children: [{ path: allowed, name: pngName, kind: "file" }],
        },
      ],
      run: ["memory.md", pngName].map((path) => ({ path, name: path, kind: "file" })),
    });
    expect(await f.json(server, `${taskPath("alpha", "empty-task")}/artifacts`)).toEqual({
      spec: [],
      run: [],
    });
    expect(await f.json(server, artifactRoute("artifact", "run", pngName))).toEqual(
      metadata("run", pngName, pngType, png.length),
    );
    expect(await f.json(server, artifactRoute("artifact", "run", "memory.md"))).toMatchObject({
      scope: "run",
      path: "memory.md",
      text: expect.stringContaining(`# Task ${taskId} · OPEN\n\n${taskId} ·`),
      truncated: false,
    });
    await media(server.port!, artifactRoute("artifact-media", "run", pngName), png, pngType, String(binding));
    for (const endpoint of endpoints) {
      for (const parameters of [
        query("git", allowed),
        "scope=spec",
        `path=${allowed}`,
        query("spec", ""),
        `${query("spec", allowed)}&scope=run`,
        `${query("spec", allowed)}&path=${allowed}`,
      ]) {
        const response = await f.exchange(server, `${task}/${endpoint}?${parameters}`);
        rejection(response, 400, "invalid_request", undefined, [f.root]);
      }
      for (const path of [
        foreign,
        `../foreign-task/${pngName}`,
        `%2e%2e%2fforeign-task%2f${pngName}`,
        `outside-dir/${pngName}`,
        "outside-file.png",
        "special.png",
      ]) {
        const response = await f.exchange(server, artifactRoute(endpoint, "spec", path));
        rejection(response, 403, "forbidden", "resource", [f.root]);
      }
      for (const [base, scope] of [
        [task, undefined],
        [taskPath("bravo", taskId), undefined],
        [taskPath("alpha", "foreign-task"), "task"],
        [taskPath("unknown", "foreign-task"), "instance"],
      ] as const) {
        const response = await f.exchange(server, artifactRoute(endpoint, "spec", pngName, base));
        rejection(response, 404, "not_found", scope, [f.root]);
      }
      const path = artifactRoute(endpoint, "spec", allowed);
      for (const options of [{ origin: "https://example.invalid" }, { host: "example.invalid" }]) {
        rejection(await f.exchange(server, path, options), 403, "forbidden", undefined, [f.root]);
      }
      for (const method of ["POST", "OPTIONS"]) {
        const response = await f.exchange(server, path, { origin, method });
        rejection(response, 405, "method_not_allowed", undefined, [f.root]);
        expect(response.headers.allow).toBe("GET");
      }
    }
  } finally {
    await f.close();
  }
});

test("A02 reevaluates listed files and the registry and restores access after safe replacement", async () => {
  const f = httpFixture();
  try {
    const alpha = imageWorkspace(f);
    alpha.ledger!.db.exec("PRAGMA journal_mode=DELETE");
    const file = join(alpha.artifactRoot, pngName);
    const bytes = Buffer.concat([png, Buffer.from(pngMarker)]);
    const foreign = join(f.root, "outside.png");
    writeFixtureFile(file, bytes);
    writeFixtureFile(foreign, Buffer.concat([png, Buffer.from(foreignMarker)]));
    const database = readFileSync(alpha.dbPath);
    f.registry();
    const server = f.start();
    await f.json(server, `${task}/artifacts`);
    const route = (endpoint: (typeof endpoints)[number]) => artifactRoute(endpoint, "spec", pngName);
    const initial = await f.exchange(server, route("artifact"));
    expect(initial.status).toBe(200);
    await media(
      server.port!,
      route("artifact-media"),
      bytes,
      pngType,
      String(initial.headers["x-forge-binding"]),
    );

    renameSync(file, file + ".saved");
    symlinkSync(foreign, file);
    for (const endpoint of endpoints) {
      rejection(await f.exchange(server, route(endpoint)), 403, "forbidden", "resource", [f.root]);
    }
    unlinkSync(file);
    renameSync(file + ".saved", file);
    f.registry([]);
    for (const endpoint of endpoints) {
      rejection(await f.exchange(server, route(endpoint)), 404, "not_found", "instance", [f.root]);
    }
    f.registry();
    const restored = await f.exchange(server, route("artifact"));
    expect(restored.status).toBe(200);
    expect(JSON.parse(restored.body)).toEqual(metadata("spec", pngName, pngType, bytes.length));
    await media(
      server.port!,
      route("artifact-media"),
      bytes,
      pngType,
      String(restored.headers["x-forge-binding"]),
    );
    expect(readFileSync(alpha.dbPath).equals(database)).toBe(true);
    expect(readFileSync(file).equals(bytes)).toBe(true);
  } finally {
    await f.close();
  }
});

test.each(
  endpoints.flatMap((endpoint) =>
    (["file", "ancestor"] as const).map((identity) => ({ endpoint, identity })),
  ),
)(
  "A02 refuses $endpoint after a readable $identity is swapped during bound I/O",
  async ({ endpoint, identity }) => {
    const f = sessionFixture();
    try {
      const alpha = imageWorkspace(f);
      alpha.ledger!.db.exec("PRAGMA journal_mode=DELETE");
      const name = `nested/${pngName}`;
      const file = join(alpha.artifactRoot, name);
      const path = identity === "ancestor" ? dirname(file) : file;
      const replacement = path + ".new";
      const bytes = Buffer.concat([png, Buffer.from(pngMarker)]);
      writeFixtureFile(file, bytes);
      writeFixtureFile(identity === "ancestor" ? join(replacement, pngName) : replacement, png);
      const originalFile = identity === "ancestor" ? join(path + ".old", pngName) : path + ".old";
      const database = readFileSync(alpha.dbPath);
      f.registry();
      const server = await f.start("override", { path: file, swap: { path, replacement } });
      const route = artifactRoute(endpoint, "spec", name);
      const blocked = await f.exchange(server, route);
      const probe = await server.probe();
      expect(probe.reads.some(({ path, bytes }) => path === file && bytes > 0)).toBe(true);
      expect(probe.entries).toContainEqual({ path, operation: "swapAfterRead" });
      rejection(blocked, 403, "forbidden", "resource", [f.root]);

      const restored = await f.exchange(server, artifactRoute("artifact", "spec", name));
      expect(restored.status).toBe(200);
      expect(JSON.parse(restored.body)).toEqual(metadata("spec", name, pngType, png.length));
      await media(
        server.port,
        artifactRoute("artifact-media", "spec", name),
        png,
        pngType,
        String(restored.headers["x-forge-binding"]),
      );
      expect(readFileSync(alpha.dbPath).equals(database)).toBe(true);
      expect(readFileSync(originalFile).equals(bytes)).toBe(true);
      expect(readFileSync(file).equals(png)).toBe(true);
    } finally {
      await f.close();
    }
  },
);

test("A03 admits only matching image signatures and serves exact bytes and response headers", async () => {
  const f = httpFixture();
  try {
    const { artifactRoot } = imageWorkspace(f);
    const jpeg = formats[1];
    const cases = [...formats, ["one.JPEG", jpeg[1], jpeg[2]] as const];
    for (const [name, , contents] of cases)
      writeFixtureFile(join(artifactRoot, name), Buffer.from(contents, "base64"));
    writeFixtureFile(join(artifactRoot, "mismatch.GiF"), png);
    writeFixtureFile(join(artifactRoot, "plain.webp"), foreignMarker);
    writeFixtureFile(join(artifactRoot, "partial.PNG"), png.subarray(0, 6));
    writeFixtureFile(join(artifactRoot, "unknown.dat"), png);
    writeFixtureFile(join(artifactRoot, "executable.svg"), svg);
    f.registry();
    const server = f.start();
    const binding = (await f.exchange(server, `${task}/artifacts`)).headers["x-forge-binding"];
    expect(binding).toEqual(expect.any(String));
    for (const [name, mime, contents] of cases) {
      const bytes = Buffer.from(contents, "base64");
      expect(await f.json(server, artifactRoute("artifact", "spec", name))).toEqual(
        metadata("spec", name, mime, bytes.length),
      );
      await media(server.port!, artifactRoute("artifact-media", "spec", name), bytes, mime, String(binding));
    }
    for (const endpoint of endpoints) {
      for (const name of ["mismatch.GiF", "plain.webp", "partial.PNG"]) {
        rejection(
          await f.exchange(server, artifactRoute(endpoint, "spec", name)),
          400,
          "unsupported_artifact",
          undefined,
          [f.root],
        );
      }
    }
    for (const name of ["unknown.dat", "executable.svg"]) {
      rejection(
        await f.exchange(server, artifactRoute("artifact-media", "spec", name)),
        400,
        "unsupported_artifact",
        undefined,
        [f.root],
      );
    }
  } finally {
    await f.close();
  }
});

test("A04 applies inclusive image limits, bounds oversized I/O and preserves safe UTF-8 text previews", async () => {
  const f = sessionFixture();
  try {
    const { path: root, artifactRoot } = imageWorkspace(f, "runs");
    const exact = join(artifactRoot, "exact.png");
    const over = join(artifactRoot, "over.png");
    const sparse = join(artifactRoot, "sparse.png");
    for (const [path, size] of [
      [exact, maxImageBytes],
      [over, maxImageBytes + 1],
      [sparse, 128 * maxImageBytes],
    ] as const) {
      writeFixtureFile(path, png);
      truncateSync(path, size);
    }
    writeFixtureFile(join(artifactRoot, "utf8.md"), "样本 français 🦊\nAPI_TOKEN=TEXT_PRIVATE_MARKER\n");
    const completeLines = "样本\n".repeat(Math.floor((maxTextBytes - 10) / Buffer.byteLength("样本\n")));
    writeFixtureFile(join(artifactRoot, "large.md"), completeLines + "API_TOKEN=EDGE_TEXT_PRIVATE_MARKER\n");
    writeFixtureFile(join(artifactRoot, "invalid.md"), Uint8Array.of(0xc3, 0x28));
    writeFixtureFile(join(artifactRoot, "executable.svg"), svg);
    f.registry();
    const server = await f.start("override", {
      path: sparse,
      directRead: { root, taskId, scope: "run", name: "sparse.png" },
    });
    const direct = await server.probe("probeArtifactReader");
    expect(direct.directArtifactError).toEqual({ status: 413, code: "artifact_too_large" });
    expect(direct.largestBuffer).toBeLessThanOrEqual(maxImageBytes + 1);
    for (const read of direct.reads) {
      expect(read.position + read.requested).toBeLessThanOrEqual(maxImageBytes + 1);
    }
    expect(direct.entries).not.toContainEqual({ path: sparse, operation: "readFile" });
    const route = (endpoint: (typeof endpoints)[number], name: string) =>
      artifactRoute(endpoint, "run", name);
    const exactResult = await f.exchange(server, route("artifact", "exact.png"));
    expect(exactResult.status).toBe(200);
    expect(JSON.parse(exactResult.body)).toEqual(metadata("run", "exact.png", pngType, maxImageBytes));
    await media(
      server.port,
      route("artifact-media", "exact.png"),
      readFileSync(exact),
      pngType,
      String(exactResult.headers["x-forge-binding"]),
    );
    for (const endpoint of endpoints) {
      for (const name of ["over.png", "sparse.png"]) {
        rejection(await f.exchange(server, route(endpoint, name)), 413, "artifact_too_large", undefined, [
          f.root,
        ]);
      }
    }
    const probe = await server.probe();
    expect(probe.entries.some(({ path }) => path === sparse)).toBe(true);
    expect(probe.entries).not.toContainEqual({ path: sparse, operation: "readFile" });
    for (const read of probe.reads) {
      expect(read.position + read.requested).toBeLessThanOrEqual(maxImageBytes + 1);
    }

    expect(await f.json(server, route("artifact", "utf8.md"))).toEqual({
      scope: "run",
      path: "utf8.md",
      text: "样本 français 🦊\nAPI_TOKEN=***\n",
      markdown: [["p", ["样本 français 🦊\nAPI_TOKEN=***"]]],
      truncated: false,
    });
    const large = await f.json<{ scope: string; path: string; text: string; truncated: boolean }>(
      server,
      route("artifact", "large.md"),
    );
    expect(large).toEqual({ scope: "run", path: "large.md", text: completeLines, truncated: true });
    expect(Buffer.byteLength(large.text)).toBeLessThanOrEqual(maxTextBytes);
    rejection(
      await f.exchange(server, route("artifact", "invalid.md")),
      400,
      "unsupported_artifact",
      undefined,
      [f.root],
    );
    expect(await f.json(server, route("artifact", "executable.svg"))).toEqual({
      scope: "run",
      path: "executable.svg",
      text: svg,
      truncated: false,
    });
  } finally {
    await f.close();
  }
}, 15_000);
