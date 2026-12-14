import { expect, test } from "bun:test";
import { readFileSync, symlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";
import { fixturePage, httpFixture, writeFixtureFile } from "./http-fixture";

const bookPage = "<!doctype html><title>Fixture book</title><script>window.book = true;</script>";
const chapterPage = "<!doctype html><title>Fixture chapter</title>";
const baselineCsp =
  "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function docsFixture() {
  const f = httpFixture();
  const staticRoot = join(dirname(f.staticRoot), "dist", "ui");
  const docsRoot = join(dirname(staticRoot), "docs");
  writeFixtureFile(join(staticRoot, "index.html"), fixturePage);
  writeFixtureFile(join(docsRoot, "index.html"), bookPage);
  writeFixtureFile(join(docsRoot, "nested/index.html"), "<title>Nested index</title>");
  writeFixtureFile(join(docsRoot, "nested/chapter.html"), chapterPage);
  return { ...f, docsRoot, start: (options = {}) => f.start({ staticRoot, ...options }) };
}

/** Write the request line directly so the client does not remove dot segments or decode bytes. */
async function rawGet(port: number, target: string) {
  const requestLine = `GET ${target} HTTP/1.1`;
  const response = await new Promise<string>((resolve, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port }, () => {
      socket.write(`${requestLine}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    let received = "";
    socket.setEncoding("utf8");
    socket.setTimeout(8000, () => socket.destroy(new Error("Timed out reading the raw response")));
    socket.on("data", (part) => {
      received += part;
    });
    socket.on("end", () => resolve(received));
    socket.on("error", reject);
  });
  return { requestLine, response, status: Number(/^HTTP\/1\.[01] (\d{3})\b/.exec(response)?.[1]) };
}

test("docs H01 redirects and serves root, nested index, chapter and assets by original bytes", async () => {
  const f = docsFixture();
  try {
    const assets = [
      ["toc.js", "text/javascript", "window.toc = [];"],
      ["theme.css", "text/css", "body { color: black; }"],
      ["search.json", "application/json", "[]"],
      ["favicon.svg", "image/svg+xml", '<svg xmlns="http://www.w3.org/2000/svg"/>'],
      ["favicon.png", "image/png", Uint8Array.of(137, 80, 78, 71, 0, 255)],
      ["fonts/regular.woff2", "font/woff2", Uint8Array.of(119, 79, 70, 50, 0, 255)],
      ["fonts/NOTICE.txt", "text/plain", "Synthetic font notice"],
      [".nojekyll", "application/octet-stream", ""],
    ] as const;
    for (const [file, , bytes] of assets) writeFixtureFile(join(f.docsRoot, file), bytes);
    const server = f.start();
    const origin = `http://127.0.0.1:${server.port}`;
    const redirect = await fetch(origin + "/docs", { redirect: "manual", headers: { origin } });
    expect(redirect.status).toBeGreaterThanOrEqual(300);
    expect(redirect.status).toBeLessThan(400);
    expect(redirect.headers.get("location")).toBe("/docs/");
    expect(await f.json(server, "/api/instances")).toMatchObject({ instances: [] });
    for (const [path, file, mime] of [
      ["", "index.html", "text/html"],
      ["nested/", "nested/index.html", "text/html"],
      ["nested/chapter.html", "nested/chapter.html", "text/html"],
      ...assets.map(([file, mime]) => [file, file, mime]),
    ]) {
      const expected = readFileSync(join(f.docsRoot, file));
      for (const query of ["", "?cache=book-revision"]) {
        const response = await fetch(origin + "/docs/" + path + query, { headers: { origin } });
        expect(response.status, path).toBe(200);
        expect(response.headers.get("content-type")?.split(";")[0], path).toBe(mime);
        expect(Buffer.from(await response.arrayBuffer()), path).toEqual(expected);
      }
    }
  } finally {
    await f.close();
  }
});

test("docs H02 applies loopback, source and method checks before redirecting or reading files", async () => {
  const f = docsFixture();
  try {
    expect(() => f.start({ host: "0.0.0.0" })).toThrow(/127\.0\.0\.1/);
    const server = f.start();
    expect(server.hostname).toBe("127.0.0.1");
    const origin = `http://127.0.0.1:${server.port}`;
    const file = join(f.docsRoot, "nested/chapter.html");
    const before = new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
    for (const path of ["/docs", "/docs/nested/chapter.html"]) {
      for (const headers of [{ host: `fixture.invalid:${server.port}` }, { origin: "http://localhost:9" }]) {
        for (const method of ["GET", "POST"]) {
          const denied = await f.exchange(server, path, { ...headers, method });
          const baseline = await f.exchange(server, "/api/health", { ...headers, method });
          expect(denied.status).toBe(403);
          expect(denied.headers.location).toBeUndefined();
          expect(denied.body).toBe(baseline.body);
          expect(denied.body).not.toContain(chapterPage);
        }
      }
      for (const method of ["HEAD", "PUT"]) {
        const denied = await f.exchange(server, path, { method, origin });
        expect(denied.status).toBe(405);
        expect(denied.headers.allow).toBe("GET");
        expect(denied.headers.location).toBeUndefined();
        expect(denied.body).not.toContain(chapterPage);
      }
    }
    expect(new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex")).toBe(before);
  } finally {
    await f.close();
  }
});

test("docs H03 reports missing pages and directory indexes, and keeps Observatory available when the book is missing", async () => {
  const f = docsFixture();
  try {
    const entry = "fixture-directory-entry.txt";
    writeFixtureFile(join(f.docsRoot, "no-index", entry), "fixture directory entry");
    const available = f.start();
    for (const path of ["/docs/missing.html", "/docs/no-index/"]) {
      const response = await f.exchange(available, path);
      expect(response.status, path).toBe(404);
      expect(response.body).not.toContain(fixturePage);
      expect(response.body).not.toContain(entry);
    }

    const missing = f.start({ docsRoot: join(f.root, "missing-docs") });
    const redirect = await f.exchange(missing, "/docs");
    expect(redirect.status).toBeGreaterThanOrEqual(300);
    expect(redirect.status).toBeLessThan(400);
    expect(redirect.headers.location).toBe("/docs/");
    for (const path of ["/docs/", "/docs/theme.css"]) {
      const response = await f.exchange(missing, path);
      expect(response.status, path).toBe(503);
      expect(response.body).toMatch(/bun run build|install.*(complete|full).*package/i);
      expect(response.body).not.toContain(f.root);
    }
    const home = await f.exchange(missing, "/");
    expect(home.status).toBe(200);
    expect(home.body).toBe(fixturePage);
    expect(await f.json(missing, "/api/health")).toMatchObject({
      host: "127.0.0.1",
      port: missing.port,
      pid: process.pid,
    });
  } finally {
    await f.close();
  }
});

test("docs H04 uses the sibling or explicitly injected root independently of query and workbench", async () => {
  const f = docsFixture();
  try {
    const work = f.workspace("docs-workbench");
    const workspacePage = "<title>Workspace private marker</title>";
    writeFixtureFile(join(work.path, "docs/index.html"), workspacePage);
    f.registry();
    const other = join(f.root, "injected-docs");
    const otherPage = "<title>Injected book marker</title>";
    writeFixtureFile(join(other, "index.html"), otherPage);
    const defaultServer = f.start();
    const injected = f.start({ docsRoot: other });
    for (const [server, page, override] of [
      [defaultServer, bookPage, other],
      [injected, otherPage, f.docsRoot],
    ] as const) {
      for (const query of [
        "",
        "?" +
          new URLSearchParams({
            docsRoot: override,
            root: join(work.path, "docs"),
            instance: "docs-workbench",
          }),
      ]) {
        const response = await f.exchange(server, "/docs/" + query);
        expect(response.status).toBe(200);
        expect(response.body).toBe(page);
        expect(response.body).not.toContain(workspacePage);
      }
    }
  } finally {
    await f.close();
  }
});

test("docs H05 confines raw targets and escaping symlinks without normalizing onto another handler", async () => {
  const f = docsFixture();
  try {
    const work = f.workspace("docs-private-workbench");
    f.registry();
    const outside = join(f.root, "outside");
    const marker = "FIXTURE_ROOT_OUTSIDE_BYTES";
    writeFixtureFile(join(outside, "sentinel.html"), marker);
    symlinkSync(join(outside, "sentinel.html"), join(f.docsRoot, "external.html"));
    symlinkSync(outside, join(f.docsRoot, "external-directory"));
    const server = f.start();
    const health = await f.exchange(server, "/api/health");
    const home = await f.exchange(server, "/w/docs-private-workbench");
    expect(health.status).toBe(200);
    expect(home.status).toBe(200);
    expect(home.body).toBe(fixturePage);

    const paths = [
      "/docs/../api/health",
      "/docs/%2e%2e/api/health",
      "/docs/%2E%2E%2Fapi%2Fhealth",
      "/docs/nested/%2e%2e/%2e%2e/w/docs-private-workbench",
      "/docs/nested%5c..%5c..%5capi%5chealth",
      "/docs/chapter%00.html",
      "/docs/%GG.html",
      "/docs/external.html",
      "/docs/external-directory/sentinel.html",
    ];
    for (const path of paths) {
      const { requestLine, status, response } = await rawGet(server.port!, path);
      expect(requestLine).toBe(`GET ${path} HTTP/1.1`);
      expect(status, requestLine).toBeGreaterThanOrEqual(400);
      expect(status, requestLine).toBeLessThan(500);
      for (const text of [
        marker,
        f.root,
        outside,
        work.path,
        "docs-private-workbench",
        fixturePage,
        health.body,
      ]) {
        expect(response, requestLine).not.toContain(text);
      }
    }
  } finally {
    await f.close();
  }
});

test("docs H06 scopes book CSP and keeps the full baseline CSP on UI and API responses", async () => {
  const f = docsFixture();
  try {
    const server = f.start();
    for (const [path, status] of [
      ["/", 200],
      ["/w/alpha", 200],
      ["/api/health", 200],
      ["/api/instances/missing/overview", 404],
    ] as const) {
      const response = await f.exchange(server, path);
      expect(response.status, path).toBe(status);
      expect(response.headers["content-security-policy"], path).toBe(baselineCsp);
    }
    for (const [path, status] of [
      ["/docs/", 200],
      ["/docs/missing.html", 404],
    ] as const) {
      const response = await f.exchange(server, path);
      expect(response.status, path).toBe(status);
      expect(response.headers["x-content-type-options"]).toBe("nosniff");
      expect(response.headers["cross-origin-resource-policy"]).toBe("same-origin");
      expect(response.headers["referrer-policy"]).toBe("no-referrer");
      const csp = String(response.headers["content-security-policy"]);
      const directives = new Map(
        csp.split(";").map((part) => {
          const [name, ...values] = part.trim().split(/\s+/);
          return [name, values] as const;
        }),
      );
      for (const directive of ["frame-ancestors", "object-src", "base-uri", "form-action"])
        expect(directives.get(directive), path).toEqual(["'none'"]);
      expect(directives.get("default-src")).toEqual(["'self'"]);
      const scripts = directives.get("script-src") ?? directives.get("default-src")!;
      expect(scripts).toContain("'self'");
      const hash = new Bun.CryptoHasher("sha256").update("window.book = true;").digest("base64");
      expect(scripts.filter((source) => source !== "'self'")).toEqual(
        status === 200 ? [`'sha256-${hash}'`] : [],
      );
      for (const name of ["script-src-elem", "script-src-attr"]) {
        expect(
          (directives.get(name) ?? []).every((source) => source === "'none'" || scripts.includes(source)),
        ).toBe(true);
      }
    }
  } finally {
    await f.close();
  }
});
