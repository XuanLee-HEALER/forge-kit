import { expect } from "bun:test";
import type { Browser, Page } from "playwright-core";
import { browserFixture } from "./browser-fixture";
import { installSnapshotTrace, settleFrames, snapshotProxy } from "./browser-snapshot-fixture";

type RequestEntry = { request: string; outcome?: string };

/** Record same-origin reads at dispatch, including canceled requests and native EventSource. */
function apiTraffic(page: Page, origin: string) {
  const entries: RequestEntry[] = [];
  const phases: { name: string; from: number; to: number }[] = [];
  const pending = new WeakMap<object, RequestEntry>();
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin || !url.pathname.startsWith("/api/")) return;
    const entry = { request: `${request.method()} ${url.pathname}${url.search}` };
    pending.set(request, entry);
    entries.push(entry);
  });
  page.on("response", (response) => {
    const entry = pending.get(response.request());
    if (entry) entry.outcome = String(response.status());
  });
  page.on("requestfailed", (request) => {
    const entry = pending.get(request);
    if (entry) entry.outcome = request.failure()?.errorText ?? "failed";
  });
  return {
    entries,
    phases,
    calls: (from = 0) => entries.slice(from).map(({ request }) => request),
    phase: (name: string, from: number) => phases.push({ name, from, to: entries.length }),
  };
}

type JumpScenario = {
  page: Page;
  fixture: ReturnType<typeof browserFixture>;
  proxy: ReturnType<typeof snapshotProxy>;
  traffic: ReturnType<typeof apiTraffic>;
};

/** Drive Chrome through the unmodified built application using the shared HTTP and SSE fixture. */
export async function jumpScenario(
  chrome: Browser,
  dist: string,
  label: string,
  run: (scenario: JumpScenario) => Promise<void>,
) {
  const fixture = browserFixture(dist);
  const proxy = snapshotProxy(fixture.origin);
  const context = await chrome.newContext();
  try {
    await fixture.start();
    const page = await context.newPage();
    page.setDefaultTimeout(5_000);
    await installSnapshotTrace(page, []);
    const traffic = apiTraffic(page, proxy.origin);
    await run({ page, fixture, proxy, traffic });
    expect(traffic.calls().every((call) => call.startsWith("GET "))).toBe(true);
    const state = await page.evaluate(() => ({
      location: location.pathname + location.search,
      historyEntries: history.length,
      focus: document.activeElement?.getAttribute("aria-label") || document.activeElement?.tagName,
    }));
    console.info(
      `Chrome ${chrome.version()} ${label} ${JSON.stringify({
        ...state,
        phases: traffic.phases,
        requests: traffic.entries,
      })}`,
    );
  } finally {
    await context.close();
    await proxy.close();
    await fixture.close();
  }
}

export const jumpButton = (page: Page) => page.getByRole("button", { name: "快速跳转", exact: true });
export const jumpDialog = (page: Page) => page.getByRole("dialog", { name: "快速跳转", exact: true });
export const options = (page: Page) => jumpDialog(page).getByRole("option");

/** Check a complete interaction window against all API dispatches, including subscriptions. */
export async function quietJump({ page, traffic }: JumpScenario, act: () => Promise<void>) {
  await settleFrames(page);
  const before = traffic.entries.length;
  await act();
  await settleFrames(page);
  expect(traffic.calls(before).every((call) => call === "GET /api/home")).toBe(true);
  traffic.phase("panel", before);
}

/** Wait for the visible selected option after filtering a newly opened or existing panel. */
export async function selectJumpOption(page: Page, query: string, label: string) {
  await jumpDialog(page).locator("input").fill(query);
  const selected = jumpDialog(page).locator('[role="option"][aria-selected="true"]');
  await selected.filter({ hasText: label }).waitFor();
  expect(await selected.count()).toBe(1);
}

export const failureMessage = "Fixture temporary snapshot failure";
export function transientFailure(reply: { status: number; body: string }) {
  reply.status = 503;
  reply.body = JSON.stringify({
    error: { code: "ledger_busy", message: failureMessage, retryable: true },
  });
}
