import { currentVersion } from "../helpers/current-version";
import { expect } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { stringify } from "yaml";
import { Ledger } from "../../src/ledger/store";
import { ledgerDbPath } from "../../src/ledger/base/types";
import type { Registry } from "../../src/instance-registry/registry";
import { startUiServer } from "../../src/ui/http/server";
import { sandbox } from "../helpers/sandbox";

export const fixtureTime = "2026-01-01T00:00:00.000Z";
export const fixturePage = "<!doctype html><title>Fixture Observatory</title>";

export function writeFixtureFile(path: string, body: string | Uint8Array) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body);
}

/** Start a real server over disposable workbenches, without consulting user configuration. */
export function httpFixture() {
  const sandboxRoot = sandbox();
  const root = realpathSync(sandboxRoot.root);
  const registryPath = join(root, "registry", "ui-registry.json");
  const staticRoot = join(root, "dist");
  const calls = join(root, "unexpected-action");
  const options = { host: "127.0.0.1", port: 0, registryPath, staticRoot };
  const ledgers: Ledger[] = [];
  const servers: ReturnType<typeof startUiServer>[] = [];
  const entries: Registry["instances"] = [];
  writeFixtureFile(join(staticRoot, "index.html"), fixturePage);
  writeFixtureFile(join(staticRoot, "app.js"), "const fixtureJS = true;");
  writeFixtureFile(join(staticRoot, "app.css"), "body { color: black; }");
  writeFixtureFile(
    join(sandboxRoot.bin, "git"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
exit 93
`,
  );
  chmodSync(join(sandboxRoot.bin, "git"), 0o755);

  function registry(instances = entries) {
    writeFixtureFile(
      registryPath + ".next",
      JSON.stringify({
        schema_version: 1,
        service: { host: "127.0.0.1", port: 4318, kit_root: null, kit_version: null },
        instances,
      } satisfies Registry),
    );
    renameSync(registryPath + ".next", registryPath);
  }

  function workspace(id: string, { offline = false, missing = false } = {}) {
    const path = join(root, id);
    entries.push({ id, name: id, root: path, registered_at: fixtureTime, last_seen_at: fixtureTime });
    if (!offline) {
      writeFixtureFile(
        join(path, ".workbench/workbench.yaml"),
        stringify({
          name: id,
          repos: [],
          extensions: {
            actions: {
              uiSentinel: { purpose: "verify", argv: [join(sandboxRoot.bin, "git"), "unexpected"], cwd: "." },
            },
          },
        }),
      );
      for (const name of ["models.toml", "ship-policy.yaml"]) {
        writeFixtureFile(
          join(path, ".workbench", name),
          readFileSync(join(import.meta.dir, "../../templates", name)),
        );
      }
      writeFixtureFile(
        join(path, ".workbench/kit-lock.json"),
        JSON.stringify({ kit_version: `${currentVersion}-fixture`, managed_files: {} }),
      );
    }
    if (offline || missing) return { path, dbPath: ledgerDbPath(path), ledger: undefined };
    const ledger = new Ledger(path);
    ledgers.push(ledger);
    return { path, dbPath: ledger.dbPath, ledger };
  }

  function start(overrides: Partial<Parameters<typeof startUiServer>[0]> = {}) {
    const server = startUiServer({ ...options, ...overrides });
    servers.push(server);
    return server;
  }

  /** Send a real request with a caller-controlled Host value. */
  function exchange(
    server: ReturnType<typeof startUiServer>,
    path: string,
    {
      host = `127.0.0.1:${server.port}`,
      origin,
      method = "GET",
    }: {
      host?: string;
      origin?: string;
      method?: string;
    } = {},
  ) {
    return new Promise<{
      status: number;
      headers: Record<string, string | string[] | undefined>;
      body: string;
    }>((resolve, reject) => {
      const outgoing = request(
        {
          hostname: "127.0.0.1",
          port: server.port,
          path,
          method,
          headers: { host, ...(origin !== undefined ? { origin } : {}) },
          agent: false,
        },
        (incoming) => {
          incoming.setEncoding("utf8");
          let body = "";
          incoming.on("data", (chunk) => {
            body += chunk;
          });
          incoming.on("end", () =>
            resolve({ status: incoming.statusCode!, headers: incoming.headers, body }),
          );
          incoming.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.setTimeout(8000, () => outgoing.destroy(new Error(`Timed out reading ${path}`)));
      outgoing.end();
    });
  }

  async function json<T>(server: ReturnType<typeof startUiServer>, path: string, status = 200): Promise<T> {
    // Existing projection contract suites compare complete materializations. The new
    // endpoints and exchange() retain raw SWR observations for lifecycle assertions.
    const legacyProjection = /^\/api\/instances\/[^/]+\/(?:overview|tasks\/[^/?]+)$/.test(path);
    const deadline = performance.now() + 8_000;
    for (;;) {
      const result = await exchange(server, path);
      expect(result.status, `HTTP ${path}: ${result.body}`).toBe(status);
      expect(result.headers["content-type"]).toMatch(/^application\/json/);
      const value = JSON.parse(result.body);
      if (status !== 200 || !legacyProjection) return value as T;
      expect(typeof value.freshness?.stale).toBe("boolean");
      expect(typeof value.freshness?.refreshing).toBe("boolean");
      if (!value.freshness.stale) {
        expect(value.freshness.refreshing).toBe(false);
        expect(Number.isFinite(Date.parse(value.freshness.refreshed_at))).toBe(true);
        // Keep full-field baseline comparisons independent of the additional
        // per-materialization timestamp; SWR-specific assertions use exchange().
        const { freshness: _freshness, ...legacy } = value;
        return legacy as T;
      }
      if (performance.now() >= deadline) throw new Error("Legacy projection did not converge: " + path);
      await Bun.sleep(25);
    }
  }

  return {
    root,
    registryPath,
    staticRoot,
    options,
    registry,
    entries,
    workspace,
    start,
    exchange,
    json,
    calls,
    env: { ...sandboxRoot.env, XDG_CONFIG_HOME: join(root, "xdg"), FORGE_UI_REGISTRY: registryPath },
    read: (file: string) => readFileSync(file, "utf8"),
    async close() {
      await Promise.all(servers.map((server) => server.stop(true)));
      for (const ledger of ledgers) ledger.closeDb();
      sandboxRoot.cleanup();
    },
  };
}

export const instancePath = (id: string) => `/api/instances/${id}`;
export const taskPath = (id: string, taskId: string) => `${instancePath(id)}/tasks/${taskId}`;

/** Build a task through the same transaction path used by Forge CLI. */
export function openTask(ledger: Ledger, taskId: string, title = taskId) {
  return ledger.openTask({ task_id: taskId, title, endpoint: "local", depth: "targeted" });
}
