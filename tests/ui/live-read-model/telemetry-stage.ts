import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import {
  chromium,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
} from "playwright-core";
import { Ledger } from "../../../src/ledger/store";
import { appearances, ratio, settled } from "../browser-visual-measure";
import { type Checks, type Fixture, file, primary, ready, task, until } from "./harness";
import type { HomeData, WorkspaceData, ArchivedData, BlueprintData } from "../../../ui/src/telemetry/types";
import type { WorkflowData } from "../../../ui/src/pipeline/types";
import { prepareIntegrity } from "./telemetry-integrity";

export async function launch(f: Fixture) {
  return chromium.launch({
    executablePath:
      process.env.FORGE_BROWSER_EXECUTABLE ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    env: f.env,
    args: ["--no-proxy-server"],
  });
}

export async function withBrowser(
  f: Fixture,
  c: Checks,
  options: Parameters<Browser["newContext"]>[0],
  action: (browser: Browser, context: BrowserContext) => Promise<void>,
) {
  const browser = await launch(f);
  try {
    const context = await browser.newContext(options);
    try {
      await action(browser, context);
    } finally {
      try {
        await context.close();
      } catch {
        c.exceptions.push("browser context cleanup");
      }
    }
  } finally {
    try {
      await browser.close();
      if (browser.isConnected()) c.exceptions.push("browser cleanup incomplete");
    } catch {
      c.exceptions.push("browser cleanup");
    }
  }
}

async function contrast(c: Checks, locator: Locator, evidence: Record<string, unknown>, label: string) {
  const samples = await appearances(locator.filter({ visible: true }));
  c.assert(label + " visible samples", samples.length > 0);
  const measurements = samples.map((s) => ({
    ...s,
    contrast: ratio(s.foreground, s.background),
    minimum: s.font >= 24 || (s.font >= 18.67 && s.weight >= 700) ? 3 : 4.5,
  }));
  evidence[label] = measurements;
  c.assert(
    label + " WCAG AA",
    measurements.every((s) => s.contrast >= s.minimum),
  );
}
/** Retain synthetic route metadata and error categories, including every error occurrence. */
export async function traffic(page: Page) {
  const requests: { id: number; at: number; method: string; path: string; query: string }[] = [];
  const responses: { id: number; at: number; path: string; status: number }[] = [];
  const errors: { kind: string; category: string; requestId?: number }[] = [];
  const requestIds = new WeakMap<Request, number>();
  const outstanding = new Set<number>();
  const cancellations: { requestId: number; reason: string }[] = [];
  const starts: { token: string; path: string; requestId?: number; source: boolean }[] = [];
  await page.addInitScript(() => {
    const prefix = "fixture-network-lifecycle";
    const documentId = crypto.randomUUID();
    let sequence = 0;
    const emit = (kind: string, token: string, path: string) =>
      console.debug(prefix, JSON.stringify({ kind, token, path }));
    const nativeFetch = window.fetch;
    const observedFetch: typeof window.fetch = Object.assign(
      (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : String(input), location.href);
        const path = url.pathname + url.search;
        const token = `${documentId}:${++sequence}`;
        const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
        if (url.origin === location.origin && url.pathname.startsWith("/api/")) {
          emit("fetch", token, path);
          signal?.addEventListener("abort", () => emit("abort", token, path), { once: true });
        }
        return nativeFetch(input, init);
      },
      { preconnect: nativeFetch.preconnect },
    );
    window.fetch = observedFetch;
    const Native = window.EventSource;
    window.EventSource = class extends Native {
      constructor(input: string | URL, init?: EventSourceInit) {
        super(input, init);
        const url = new URL(input, location.href);
        const path = url.pathname + url.search;
        const token = `${documentId}:${++sequence}`;
        emit("source", token, path);
        const close = this.close.bind(this);
        this.close = () => {
          emit("close", token, path);
          close();
        };
      }
    };
  });
  page.on("console", (message) => {
    const prefix = "fixture-network-lifecycle ";
    if (message.type() !== "debug" || !message.text().startsWith(prefix)) return;
    const { kind, token, path } = JSON.parse(message.text().slice(prefix.length));
    if (kind === "fetch" || kind === "source") starts.push({ token, path, source: kind === "source" });
    else {
      const start = starts.find((entry) => entry.token === token);
      if (start?.requestId !== undefined)
        cancellations.push({
          requestId: start.requestId,
          reason: kind === "abort" ? "fetch signal aborted" : "EventSource.close",
        });
    }
  });
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      for (const requestId of outstanding) cancellations.push({ requestId, reason: "document navigation" });
    if (url.pathname.startsWith("/api/")) {
      const id = requests.length;
      outstanding.add(id);
      const path = url.pathname + url.search;
      const start =
        starts.find((entry) => entry.path === path && entry.requestId === undefined) ??
        starts.findLast((entry) => entry.path === path && entry.source);
      if (start) start.requestId = id;
      requestIds.set(request, id);
      requests.push({
        id,
        at: performance.now(),
        method: request.method(),
        path: url.pathname,
        query: url.search,
      });
    }
  });
  page.on("requestfinished", (request) => {
    const id = requestIds.get(request);
    if (id !== undefined) outstanding.delete(id);
  });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (url.pathname.startsWith("/api/"))
      responses.push({
        id: requestIds.get(response.request()) ?? -1,
        at: performance.now(),
        path: url.pathname,
        status: response.status(),
      });
  });
  page.on("console", (message) => {
    if (message.type() === "error")
      errors.push({
        kind: "console",
        category:
          message.text().match(/net::ERR_[A-Z_]+/)?.[0] ??
          (message.text().includes("status of 503") ? "HTTP 503" : "console error"),
      });
  });
  page.on("pageerror", (error) => errors.push({ kind: "pageerror", category: error.name }));
  page.on("requestfailed", (request) => {
    const id = requestIds.get(request);
    if (id !== undefined) outstanding.delete(id);
    errors.push({
      kind: "requestfailed",
      category: request.failure()?.errorText ?? "network failure",
      requestId: id,
    });
  });
  return {
    requests,
    responses,
    errors,
    cancellations,
    async close() {
      for (const requestId of outstanding) cancellations.push({ requestId, reason: "test page teardown" });
      await page.close();
    },
    assertCancellations(c: Checks, label: string) {
      const failures = errors.filter((error) => error.kind === "requestfailed");
      for (const error of failures) {
        const check = label + " cancellation evidence " + error.requestId;
        if (
          error.category === "net::ERR_ABORTED" &&
          cancellations.some((entry) => entry.requestId === error.requestId)
        )
          c.passed.push(check);
        else c.failed.push(check);
      }
    },
    boundary(
      c: Checks,
      label: string,
      from: number,
      paths: string[],
      required = paths,
      sessionStream = false,
    ) {
      const observed = requests.slice(from);
      c.assert(
        label + " allowed GET-only routes",
        observed.every((r) => {
          if (r.method !== "GET") return false;
          if (paths.includes(r.path)) return true;
          if (r.path !== "/api/events") return false;
          if (!r.query) return true;
          const params = new URLSearchParams(r.query);
          return (
            sessionStream &&
            params.size === 2 &&
            params.get("instance") === "alpha" &&
            params.get("task") === "shared-task"
          );
        }),
      );
      for (const path of required)
        c.assert(
          label + " requested " + path,
          observed.some((r) => r.path === path),
        );
    },
  };
}

export async function visible(c: Checks, label: string, locator: Locator) {
  c.observations.pendingCheck = label;
  await locator.first().waitFor({ state: "visible", timeout: 20_000 });
  delete c.observations.pendingCheck;
  c.assert(label, await locator.first().isVisible());
}

async function contains(c: Checks, label: string, locator: Locator, values: unknown[]) {
  for (const value of values)
    if (value !== null && value !== undefined && value !== "") {
      const present = await until(async () => (await locator.innerText()).includes(String(value)), Boolean);
      c.assert(label + " displays " + String(value), present);
    }
}

function number(value: number | null) {
  return value == null ? "未知" : value.toLocaleString("en-US");
}

export function setupTelemetry(f: Fixture) {
  const alpha = f.workspace("alpha", 43);
  f.workspace("beta");
  f.attach(alpha.path);
  const ledger = new Ledger(alpha.path);
  try {
    ledger.openTask({
      task_id: "child-task",
      title: "Nested fixture",
      parent_task_id: "shared-task",
      endpoint: "local",
      depth: "targeted",
    });
    ledger.recordBlocker({
      task_id: "shared-task",
      blocker_id: "fixture-blocker",
      action: "open",
      summary: "Fixture blocker",
    });
    file(
      join(alpha.path, ".workbench/specs/shared-task/guide.md"),
      "# Synthetic spec\n\nFixture evidence.\n",
    );
  } finally {
    ledger.closeDb();
  }
  return alpha;
}

export async function telemetryStage(
  f: Fixture,
  c: Checks,
  reports: string,
  width: number,
  theme: "light" | "dark",
  receiptId = randomUUID(),
) {
  const alpha = setupTelemetry(f);
  const checkIntegrity = prepareIntegrity(f, c, alpha);
  await f.start();
  const height = width === 1440 ? 900 : 768;
  await withBrowser(f, c, { viewport: { width, height }, colorScheme: "dark" }, async (browser, context) => {
    const page = await context.newPage();
    const log = await traffic(page);
    const evidence: Record<string, unknown> = {
      width,
      height,
      theme,
      browser: browser.version(),
      ...log,
    };
    c.observations.matrix = evidence;
    const snapshots: string[] = [];
    const widths: { layer: string; scroll: number; client: number }[] = [];
    evidence.screenshots = snapshots;
    evidence.widths = widths;
    async function screenshot(layer: string) {
      await settled(page);
      const measured = await page.evaluate(() => ({
        scroll: document.documentElement.scrollWidth,
        client: document.documentElement.clientWidth,
      }));
      widths.push({ layer, ...measured });
      c.assert(layer + " no page overflow", measured.scroll === measured.client);
      const name = receiptId + "-telemetry-" + width + "-" + theme + "-" + layer + ".png";
      const body = await page
        .locator("body")
        .evaluate((node) =>
          [
            (node as HTMLElement).innerText,
            ...Array.from(
              node.querySelectorAll("[title],input"),
              (e) => (e as HTMLElement).title + ((e as HTMLInputElement).value ?? ""),
            ),
          ].join("\n"),
        );
      c.assert(
        layer + " synthetic screenshot",
        ![f.root, homedir(), tmpdir(), process.cwd()].some((path) => body.includes(path)) &&
          !/\/(?:Users|home|private\/var|var\/folders|tmp)\//.test(body),
      );
      await page.screenshot({ path: join(reports, name), fullPage: true });
      snapshots.push(name);
    }
    const href = "/w/alpha/tasks/shared-task";
    const cdp = await context.newCDPSession(page);
    const frames: { event: string; id: string; at: number }[] = [];
    evidence.frames = frames;
    await cdp.send("Network.enable");
    cdp.on("Network.eventSourceMessageReceived", (message) => {
      frames.push({ event: message.eventName, id: message.eventId, at: performance.now() });
    });
    try {
      await page.goto(f.origin + "/");
      await visible(c, "L0 alpha", page.locator('a[href="/w/alpha"]'));
      await visible(c, "L0 beta", page.locator('a[href="/w/beta"]'));
      const home = (await ready(f, "/api/home")).body as unknown as HomeData;
      for (const instance of home.instances) {
        const panel = page
          .locator("section")
          .filter({ has: page.locator('a[href="/w/' + instance.id + '"]') })
          .first();
        for (const row of instance.active_tasks ?? []) {
          const link = panel.getByRole("link", { name: row.title, exact: true });
          await visible(c, "T03 row " + row.task_id, link);
          await contains(c, "T03 row", link.locator("xpath=ancestor::tr"), [
            row.task_id,
            ...Object.values(row.nodes ?? {}),
            number(row.gap_count),
            number(row.open_blockers),
          ]);
        }
        await contains(c, "T03 health", panel, [
          instance.id,
          instance.kit_version,
          instance.health.status,
          number(instance.archived_count),
          number(instance.health.issue_count),
          instance.health.top_issue?.check,
          number(instance.health.hooks_trusted),
          number(instance.health.hooks_total),
        ]);
      }
      c.assert("T03 root route", new URL(page.url()).pathname === "/");
      c.assert(
        "T02 default light (OS dark)",
        (await page.locator("html").getAttribute("data-theme")) === "light",
      );
      const beforeTheme = log.requests.length;
      if (theme === "dark") await page.getByRole("button", { name: /主题|深色/ }).click();
      c.assert("T02 chosen theme", (await page.locator("html").getAttribute("data-theme")) === theme);
      c.assert("T02 no theme business requests", log.requests.length === beforeTheme);
      await page.reload();
      await visible(c, "T02 home after reload", page.locator('a[href="/w/alpha"]'));
      c.assert("T02 persisted theme", (await page.locator("html").getAttribute("data-theme")) === theme);
      await screenshot("L0");
      await contrast(c, page.getByRole("heading", { name: "工作台总览" }), evidence, "L0 ordinary contrast");
      await contrast(c, page.locator(".telemetry-subtle"), evidence, "L0 subdued contrast");
      await contrast(c, page.locator(".telemetry-signal"), evidence, "L0 status contrast");
      evidence.table = await appearances(page.locator("td.telemetry-mono"));
      await visible(c, "T08 native connected", page.locator('[data-connection="connected"]'));
      const eventStart = frames.length;
      const refreshStart = log.requests.length;
      f.workspace("gamma");
      f.registry();
      const registryFrame = await until(
        async () => frames.slice(eventStart).find((frame) => frame.event === "registry.updated"),
        Boolean,
      );
      c.assert("T08 registry frame has event ID", registryFrame?.id);
      await visible(c, "T08 actual registration update", page.locator('a[href="/w/gamma"]'));
      c.assert(
        "T08 browser requested home after registry frame",
        log.requests
          .slice(refreshStart)
          .some((request) => request.path === "/api/home" && request.at >= registryFrame.at),
      );
      log.boundary(c, "T03 L0", 0, ["/api/home"]);
      const jump = page.getByRole("button", { name: "快速跳转" });
      await jump.focus();
      await page.keyboard.press("Meta+k");
      await visible(c, "T02 jump dialog", page.getByRole("dialog"));
      await screenshot("jump");
      await page.keyboard.press("Escape");
      c.assert("T02 jump focus returned", await jump.evaluate((el) => el === document.activeElement));
      const [focus] = await appearances(jump);
      evidence.focus = focus;
      c.assert(
        "jump focus contrast",
        focus.outline.visible &&
          !focus.outline.clipped &&
          focus.outline.width >= 1 &&
          focus.outline.style !== "none" &&
          ratio(focus.outline.color, focus.parent) >= 3,
      );
      const workspaceStart = log.requests.length;
      await page.locator('a[href="/w/alpha"]').first().click();
      await visible(c, "T04 workspace task", page.locator('a[href="' + href + '"]'));
      const workspace = (await ready(f, primary + "/workspace")).body as unknown as WorkspaceData;
      await contains(c, "T04 active task", page.locator("main"), [
        workspace.instance.name,
        workspace.health.status,
      ]);
      await page.getByRole("button", { name: /展开子任务 alpha fixture/ }).click();
      await contains(
        c,
        "T04 all active tasks",
        page.locator("main"),
        workspace.active_tasks?.map((t) => t.title) ?? [],
      );
      await screenshot("L1");
      log.boundary(c, "T04 initial", workspaceStart, [primary + "/workspace"]);
      const blueprintStart = log.requests.length;
      await page
        .getByRole("button", { name: /配置|蓝图/ })
        .first()
        .click();
      const blueprint = (await ready(f, primary + "/blueprint")).body as unknown as BlueprintData;
      await visible(c, "T04 blueprint extension", page.getByText("engineering", { exact: true }));
      await contains(c, "T04 blueprint fields", page.locator("main"), [
        ...Object.keys(blueprint.extensions ?? {}),
        ...(blueprint.repositories?.map((r) => r.repo) ?? []),
      ]);
      await screenshot("blueprint");
      log.boundary(
        c,
        "T04 blueprint",
        blueprintStart,
        [primary + "/blueprint", primary + "/workspace"],
        [primary + "/blueprint"],
      );
      const archiveStart = log.requests.length;
      await page.getByRole("button", { name: /归档/ }).first().click();
      let query = "?limit=20&cursor=0";
      const seen = new Set<string>();
      for (;;) {
        const archived = (await ready(f, primary + "/archived" + query)).body as unknown as ArchivedData;
        for (const row of archived.archived_tasks) {
          await visible(
            c,
            "T05 archived " + row.task_id,
            page.locator('a[href="/w/alpha/tasks/' + row.task_id + '"]'),
          );
          c.assert("T05 no repeated archive", !seen.has(row.task_id));
          seen.add(row.task_id);
        }
        if (archived.next_cursor == null) {
          c.assert("T05 all archives", seen.size === archived.total);
          break;
        }
        query = "?limit=20&cursor=" + archived.next_cursor;
        await page.getByRole("button", { name: /更多|下一页/ }).click();
      }
      const status = page.getByLabel("归档状态", { exact: true });
      const search = page.getByRole("searchbox", { name: "搜索归档任务", exact: true });
      for (const value of ["CLOSED", "CANCELLED", "ABANDONED"]) {
        const [response] = await Promise.all([
          page.waitForResponse(
            (r) =>
              new URL(r.url()).pathname === primary + "/archived" &&
              new URL(r.url()).searchParams.get("status") === value &&
              new URL(r.url()).searchParams.get("cursor") === "0",
          ),
          status.selectOption(value),
        ]);
        const body = (await response.json()) as ArchivedData;
        for (const row of body.archived_tasks) {
          c.assert("T05 filter status", row.status === value);
          await visible(c, "T05 filtered row", page.locator('a[href="/w/alpha/tasks/' + row.task_id + '"]'));
        }
      }
      await search.fill("unmatched fixture query");
      await visible(c, "T05 empty search", page.getByText("没有符合筛选条件的任务。", { exact: true }));
      await search.fill("archive-0002");
      await visible(c, "T05 search+status", page.locator('a[href="/w/alpha/tasks/archive-0002"]'));
      await screenshot("archive");
      log.boundary(
        c,
        "T05 archive",
        archiveStart,
        [primary + "/archived", primary + "/workspace", primary + "/blueprint"],
        [primary + "/archived"],
      );
      const workflowStart = log.requests.length;
      await page
        .locator('a[href="' + href + '"]')
        .first()
        .click();
      const workflow = (await ready(f, task + "/workflow")).body as unknown as WorkflowData;
      await visible(
        c,
        "T06 workflow title",
        page.getByRole("heading", { name: workflow.task.title, exact: true }),
      );
      await contains(c, "T06 identity", page.locator("main"), [
        workflow.task.task_id,

        ...(workflow.task_repos?.flatMap((r) => [r.repo, r.branch]) ?? []),
      ]);
      for (const heading of [/Spec.*Freeze/, /Phases.*Checkpoints/, /Review/, /Verify/, /Ship.*Gaps/])
        await visible(c, "T06 node " + heading, page.getByRole("heading", { name: heading }));
      if (workflow.readiness?.state)
        c.assert(
          "T06 readiness state",
          (await page.locator(".pipeline-readiness [data-state]").getAttribute("data-state")) ===
            workflow.readiness.state,
        );
      await contains(
        c,
        "T06 bindings",
        page.locator("main"),
        workflow.task_repos?.map((r) => r.head_sha) ?? [],
      );
      await contains(c, "T06 freeze", page.locator("#workflow-spec"), [workflow.spec?.freeze_seq]);
      await screenshot("L2");
      log.boundary(c, "T06 workflow", workflowStart, [task + "/workflow"]);
      const rawStart = log.requests.length;
      await page.getByRole("button", { name: /账本事件/ }).click();
      await until(async () => log.requests.slice(rawStart).some((r) => r.path === task + "/events"), Boolean);
      await visible(c, "T07 event DOM", page.getByText("TASK_OPENED", { exact: true }));
      await screenshot("L3-events");
      log.boundary(c, "T07 events", rawStart, [task + "/workflow", task + "/events"], [task + "/events"]);
      for (const [tab, label] of [
        ["changes", "仓库"],
        ["artifacts", "任务文件"],
        ["sessions", "会话树"],
        ["cost", "Token 明细"],
      ] as const) {
        const start = log.requests.length;
        await page.goto(f.origin + href + "?tab=" + tab);
        const path = task + "/" + tab;
        const request = await until(
          async () => log.requests.slice(start).find((r) => r.path === path),
          Boolean,
        );
        if (!request) throw new Error("missing initial resource request");
        const response = await until(async () => {
          // A refresh can cancel the first read. Require the same method, path and query,
          // and evidence of cancellation for every superseded attempt.
          const attempts = log.requests
            .slice(request.id)
            .filter((r) => r.method === request.method && r.path === path && r.query === request.query);
          return attempts.find(
            (attempt, index) =>
              log.responses.some((r) => r.id === attempt.id && r.status === 200) &&
              attempts
                .slice(0, index)
                .every(
                  (prior) =>
                    log.errors.some((e) => e.requestId === prior.id && e.category === "net::ERR_ABORTED") &&
                    !log.responses.some((r) => r.id === prior.id && r.status !== 200),
                ),
          );
        }, Boolean);
        c.assert("T07 same-scope response 200 " + tab, Boolean(response));
        const marker =
          tab === "changes"
            ? page.getByLabel(label, { exact: true })
            : tab === "artifacts"
              ? page.getByRole("navigation", { name: label })
              : tab === "cost"
                ? page.getByRole("heading", { name: label, exact: true })
                : page.getByLabel(label, { exact: true });
        await visible(c, "T07 deep DOM " + tab, marker);
        log.boundary(
          c,
          "T07 deep route " + tab,
          start,
          [task + "/workflow", path],
          [path],
          tab === "changes" || tab === "sessions",
        );
        await screenshot("L3-" + tab);
        c.assert("T07 deep link retained " + tab, new URL(page.url()).searchParams.get("tab") === tab);
      }
      await page.goto(f.origin + href + "?tab=overview");
      await visible(c, "T07 overview compatibility", page.getByRole("heading", { name: /Spec.*Freeze/ }));
      await page.goBack();
      c.assert("T07 back", new URL(page.url()).searchParams.get("tab") === "cost");
      await page.goForward();
      c.assert("T07 forward", new URL(page.url()).pathname === href);
    } finally {
      try {
        await cdp.detach();
      } catch {
        c.exceptions.push("browser protocol cleanup");
      }
      await log.close();
      if (log.errors.some((e) => e.kind !== "requestfailed"))
        c.failed.push("T02/T07 unexpected console/page errors");
      else c.passed.push("T02/T07 zero console/page errors");
      log.assertCancellations(c, "T02/T07");
    }
  }).finally(checkIntegrity);
}
