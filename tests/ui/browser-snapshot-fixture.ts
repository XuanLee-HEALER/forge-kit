import { expect } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright-core";

import type { browserFixture, observeBrowser } from "./browser-fixture";
import { externalWriter } from "./sse-fixture";

/** Add a browser-only observation to the standard application entry for the client identity test. */
export async function tracedSnapshotApplication() {
  const ui = join(import.meta.dir, "../../ui");
  const bundle = await Bun.build({
    entrypoints: [join(ui, "src/main.tsx")],
    tsconfig: join(ui, "tsconfig.json"),
    target: "browser",
    minify: true,
    plugins: [
      {
        name: "observe snapshot client in Chrome",
        setup(build) {
          build.onLoad({ filter: /[/\\]ui[/\\]src[/\\]client\.ts$/ }, async ({ path }) => {
            let contents = await Bun.file(path).text();
            const hooks = [
              [
                "constructor(private scope?: SnapshotScope) {}",
                "constructor(private scope?: SnapshotScope) { traceClient(this, 'create'); }",
              ],
              ["dispose(): void {", "dispose(): void { traceClient(this, 'dispose');"],
              [
                "private publish(path: string, resource: Resource<unknown>): void {",
                "private publish(path: string, resource: Resource<unknown>): void { traceClient(this, 'publish', path, resource.state);",
              ],
            ];
            for (const [signature, observed] of hooks) {
              if (!contents.includes(signature))
                throw new Error("Snapshot Chrome observation point missing: " + signature);
              contents = contents.replace(signature, observed);
            }
            return {
              loader: "ts",
              contents:
                contents +
                `
                const fixtureClients = new WeakMap();
                let nextFixtureClient = 0;
                function traceClient(client, kind, path, state) {
                  if (!fixtureClients.has(client)) fixtureClients.set(client, ++nextFixtureClient);
                  window.fixtureTrace.clients.push({
                    id: fixtureClients.get(client), kind, path, state, at: performance.now()
                  });
                }
              `,
            };
          });
        },
      },
    ],
  });
  expect(bundle.success).toBe(true);
  expect(bundle.outputs).toHaveLength(1);
  return bundle.outputs[0].text();
}

type Reply = { status: number; headers: Headers; body: string };
type Exchange = { path: string; method?: string; status?: number; phase: string; lastId?: string | null };
type Rule = {
  path: string;
  arrived: PromiseWithResolvers<Reply | undefined>;
  release: PromiseWithResolvers<void>;
  finished: PromiseWithResolvers<void>;
  before: boolean;
  transform?: (reply: Reply) => void;
};
type ResponseHold = {
  arrived: PromiseWithResolvers<void>;
  release: PromiseWithResolvers<void>;
};

/** Proxy Chrome's ordinary HTTP and native EventSource to the built local service. */
export function snapshotProxy(upstream: string) {
  const exchanges: Exchange[] = [];
  const rules: Rule[] = [];
  const responseHolds = new Map<string, ResponseHold>();
  const transforms = new Map<string, NonNullable<Rule["transform"]>>();
  const pending = new Set<Rule>();
  const streams = new Map<AbortController, string>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      const sse = url.pathname === "/api/events";
      const api = url.pathname.startsWith("/api/");
      const lastId = request.headers.get("Last-Event-ID");
      if (api) exchanges.push({ path, method: request.method, phase: "request", ...(sse ? { lastId } : {}) });
      const responseHold = responseHolds.get(path);
      const rule = rules.find((entry) => entry.path === path);
      if (rule) rules.splice(rules.indexOf(rule), 1);
      if (rule?.before) {
        rule.arrived.resolve(undefined);
        await rule.release.promise;
      }
      const controller = new AbortController();
      if (sse) streams.set(controller, path);
      try {
        const response = await fetch(upstream + path, {
          proxy: "",
          signal: controller.signal,
          headers: lastId ? { "Last-Event-ID": lastId } : undefined,
        });
        if (responseHold) {
          responseHold.arrived.resolve();
          await responseHold.release.promise;
        }
        if (sse && response.ok && response.body) {
          exchanges.push({ path, phase: "reply", status: response.status });
          const reader = response.body.getReader();
          return new Response(
            new ReadableStream({
              async pull(stream) {
                try {
                  const next = await reader.read();
                  if (next.done) {
                    streams.delete(controller);
                    exchanges.push({ path, phase: "eof" });
                    stream.close();
                  } else stream.enqueue(next.value);
                } catch {
                  streams.delete(controller);
                  exchanges.push({ path, phase: "disconnect" });
                  stream.close();
                }
              },
              cancel() {
                exchanges.push({ path, phase: "cancel" });
                streams.delete(controller);
                controller.abort();
                void reader.cancel().catch(() => {});
              },
            }),
            { status: response.status, headers: response.headers },
          );
        }
        const transform = rule?.transform ?? transforms.get(path);
        if ((!rule || rule.before) && !transform) {
          if (api) exchanges.push({ path, phase: "reply", status: response.status });
          return new Response(await response.arrayBuffer(), response);
        }
        const reply = {
          status: response.status,
          headers: new Headers(response.headers),
          body: await response.text(),
        };
        rule?.arrived.resolve(reply);
        if (rule) await rule.release.promise;
        transform?.(reply);
        exchanges.push({ path, phase: "reply", status: reply.status });
        reply.headers.delete("content-length");
        return new Response(reply.body, reply);
      } catch (error) {
        if (rule && !rule.before) rule.arrived.reject(error);
        if (responseHold) {
          responseHold.arrived.reject(error);
          await responseHold.release.promise;
        }
        return new Response(null, { status: 502 });
      } finally {
        if (rule) {
          pending.delete(rule);
          rule.finished.resolve();
        }
      }
    },
  });
  return {
    origin: `http://127.0.0.1:${server.port}`,
    exchanges,
    rewrite(path: string, transform: NonNullable<Rule["transform"]>) {
      transforms.set(path, transform);
      return () => transforms.delete(path);
    },
    hold(path: string, before = false, transform?: Rule["transform"]) {
      const rule: Rule = {
        path,
        before,
        transform,
        arrived: Promise.withResolvers<Reply | undefined>(),
        release: Promise.withResolvers<void>(),
        finished: Promise.withResolvers<void>(),
      };
      rules.push(rule);
      pending.add(rule);
      return {
        arrived: rule.arrived.promise,
        async release() {
          rule.release.resolve();
          await rule.finished.promise;
        },
      };
    },
    // Signal the first upstream response while holding every matching response until release.
    holdResponses(path: string) {
      const hold = { arrived: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      responseHolds.set(path, hold);
      return {
        arrived: hold.arrived.promise,
        release() {
          responseHolds.delete(path);
          hold.release.resolve();
        },
      };
    },
    disconnect(path?: string) {
      for (const [controller, streamPath] of streams) {
        if (path && streamPath !== path) continue;
        controller.abort();
        streams.delete(controller);
      }
    },
    async close() {
      for (const rule of pending) rule.release.resolve();
      for (const hold of responseHolds.values()) hold.release.resolve();
      await server.stop(true);
    },
  };
}

type Dom = {
  signal: string;
  at: number;
  path: string;
  tab: string | null;
  panels: string[];
  focus: string | undefined;
  days: string | undefined;
  pane: string;
  texts: string[];
  loads: number;
  blocked: boolean;
  dialog: string | undefined;
};
type Source = {
  kind: string;
  n: number;
  path: string;
  at: number;
  task?: string | null;
  event?: string;
};
type Abort = { path: string; at: number };
type ClientEvent = { id: number; kind: string; path?: string; state?: string; at: number };
type Trace = { frames: Dom[]; sources: Source[]; clients: ClientEvent[]; aborts: Abort[]; begin: () => void };
declare global {
  interface Window {
    fixtureTrace: Trace;
  }
}

/** Capture each mutation batch and animation frame before interaction, plus native network lifecycle. */
export async function installSnapshotTrace(page: Page, markers: string[]) {
  await page.addInitScript((visibleMarkers) => {
    const trace: Trace = {
      frames: [],
      sources: [],
      clients: [],
      aborts: [],
      begin() {
        trace.frames = [];
        capture("before");
      },
    };
    window.fixtureTrace = trace;
    const capture = (signal: string) => {
      const workspace = document.querySelector("main.workspace");
      if (!workspace) return;
      const pane = workspace.querySelector(".pipeline-header, .cost-page, .telemetry-page, .landing");
      const targets = Array.from(
        workspace.querySelectorAll(
          "h1, h2, .telemetry-page a, .session-id, [role=tabpanel]:not([hidden]), .cost-sections, [role=alert]",
        ),
      );
      const lines = [...targets, ...document.querySelectorAll('.breadcrumbs [aria-current="page"]')].map(
        (target) => target.textContent ?? "",
      );
      const texts = visibleMarkers.filter((marker) => lines.some((line) => line.includes(marker)));
      trace.frames.push({
        signal,
        at: performance.now(),
        path: location.pathname,
        tab: new URLSearchParams(location.search).get("tab"),
        panels: Array.from(
          workspace.querySelectorAll('[role="tabpanel"]:not([hidden])'),
          (panel) => panel.id,
        ),
        focus: document.activeElement?.id,

        days: workspace.querySelector('.cost-windows [aria-pressed="true"]')?.textContent ?? undefined,
        pane: pane?.className.toString() ?? "",
        texts,
        loads: workspace.querySelectorAll(".loading-note").length,
        blocked: workspace.textContent?.includes("正在连接工作台…") ?? false,
        dialog: workspace.querySelector("dialog[open] h2")?.textContent ?? undefined,
      });
    };
    new MutationObserver(() => capture("mutation")).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
    const frame = () => {
      capture("frame");
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    const realFetch = window.fetch;
    Object.defineProperty(window, "fetch", {
      value: (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input.toString(), location.href);
        (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.addEventListener(
          "abort",
          () => {
            trace.aborts.push({ path: url.pathname + url.search, at: performance.now() });
          },
          { once: true },
        );
        return realFetch(input, init);
      },
    });
    const Native = window.EventSource;
    let count = 0;
    window.EventSource = class extends Native {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        const n = ++count;
        const resolved = new URL(url, location.href);
        const path = resolved.pathname + resolved.search;
        const record = (kind: string, detail: Partial<Source> = {}) =>
          trace.sources.push({ kind, n, path, at: performance.now(), ...detail });
        record("create");
        this.addEventListener("open", () => record("open"));
        this.addEventListener("error", () => record("error"));
        for (const kind of [
          "ledger.milestone",
          "snapshot.required",
          "approval.changed",
          "instance.health",
          "session.activity",
          "registry.updated",
        ]) {
          this.addEventListener(kind, (event) => {
            const payload = JSON.parse((event as MessageEvent<string>).data);
            record(kind, { task: payload.task_id, event: payload.event_type });
          });
        }
        const close = this.close.bind(this);
        this.close = () => {
          record("close");
          close();
        };
      }
    };
  }, markers);
}

export const beginFrames = (page: Page) => page.evaluate(() => window.fixtureTrace.begin());
export const traceAt = (page: Page) =>
  page.evaluate(() => {
    const { frames, sources, clients, aborts } = window.fixtureTrace;
    return { frames, sources, clients, aborts };
  });

export async function settleFrames(page: Page) {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

export async function observedSource(page: Page, kind: string, path: string, count = 1, task?: string) {
  await page.waitForFunction(
    ({ kind, path, count, task }) =>
      window.fixtureTrace.sources.filter(
        (source) =>
          source.kind === kind && source.path === path && (task === undefined || source.task === task),
      ).length >= count,
    { kind, path, count, task },
  );
}

/** A committed decision supplies a real milestone, while a title edit makes the next snapshot visible. */
export function advance(
  fixture: ReturnType<typeof browserFixture>,
  root: string,
  task: string,
  marker: string,
) {
  externalWriter(
    fixture,
    root,
    `
    const [task, marker] = args;
    ledger.db.query("UPDATE tasks SET title=? WHERE task_id=?").run(marker, task);
    ledger.recordDecision({ task_id: task, key: marker, summary: marker });
    ledger.db.query("PRAGMA wal_checkpoint(PASSIVE)").get();
  `,
    [task, marker],
  );
}
export async function checkFrames(
  page: Page,
  path: string,
  options: {
    required?: string[];
    forbidden?: string[];
    noLoading?: boolean;
    noDialog?: boolean;
    days?: string;
  },
  preserve: (frames: Dom[]) => void,
) {
  await settleFrames(page);
  const frames = (await traceAt(page)).frames.filter(
    (sample) =>
      sample.path === path && sample.signal !== "before" && (!options.days || sample.days === options.days),
  );
  preserve(frames);
  expect(frames.some(({ signal }) => signal === "mutation")).toBe(true);
  expect(frames.some(({ signal }) => signal === "frame")).toBe(true);
  for (const sample of frames) {
    expect(sample.blocked).toBe(false);
    if (options.required)
      expect(sample.texts.some((marker) => options.required?.includes(marker))).toBe(true);
    if (options.forbidden)
      expect(sample.texts.filter((marker) => options.forbidden?.includes(marker))).toEqual([]);
    if (options.noLoading) expect(sample.loads).toBe(0);
    if (options.noDialog) expect(sample.dialog).toBeUndefined();
  }
}

/** Persist sanitized evidence on explicit development runs and summarize it in formal checks. */
export async function saveSnapshotTrace(
  label: string,
  proxy: ReturnType<typeof snapshotProxy>,
  page: Page,
  traffic: ReturnType<typeof observeBrowser>,
  phases: Record<string, Dom[]>,
  started: number,
) {
  const { frames, ...timeline } = await traceAt(page);
  const dir = process.env.FORGE_BROWSER_SNAPSHOT_EVIDENCE;
  const chrome = page.context().browser()?.version();
  const http = traffic.responses;
  console.info(
    `Chrome ${label} ${JSON.stringify({
      version: chrome,
      elapsed_ms: Math.round(performance.now() - started),
      phases: Object.fromEntries(Object.entries(phases).map(([name, records]) => [name, records.length])),
      http: http.length,
      clients: timeline.clients
        .filter(({ kind }) => kind !== "publish")
        .map(({ id, kind }) => ({ id, kind })),
      sources: timeline.sources.map(({ kind, path }) => ({ kind, path })),
    })}`,
  );
  if (dir) {
    await mkdir(dir, { recursive: true });
    await Bun.write(
      join(dir, `chrome-${label}.json`),
      JSON.stringify(
        { chrome, http, exchanges: proxy.exchanges, ...timeline, phases, final: frames },
        null,
        2,
      ),
    );
  }
}
