import type { ArchivedData } from "../../../ui/src/telemetry/types";
import { type Checks, type Fixture, primary, ready, task, until } from "./harness";
import { setupTelemetry, traffic, visible, withBrowser } from "./telemetry-stage";
import { prepareIntegrity } from "./telemetry-integrity";

/** Isolate deliberate HTTP failures from the normal matrix and retain all error records. */
export async function telemetryRecovery(f: Fixture, c: Checks) {
  const alpha = setupTelemetry(f);
  const checkIntegrity = prepareIntegrity(f, c, alpha);
  await f.start();
  await withBrowser(f, c, {}, async (_browser, context) => {
    const page = await context.newPage();
    const log = await traffic(page);
    const observations: Record<string, unknown>[] = [];
    c.observations.recovery = { ...log, observations };
    await page.goto(f.origin + "/");
    await visible(c, "recovery connected global stream", page.locator('[data-connection="connected"]'));
    await visible(c, "recovery initial home", page.locator('a[href="/w/alpha"]'));
    await visible(c, "recovery initial refresh settled", page.locator(".freshness-status:not([data-state])"));
    for (const [path, route, marker] of [
      [primary + "/workspace", "/w/alpha", "alpha"],
      [primary + "/archived?limit=20&cursor=0", "archive", "archive-0000"],
      [task + "/workflow", "/w/alpha/tasks/shared-task", "alpha fixture"],
    ]) {
      const oracle = await ready(f, path);
      const [pathname, query] = path.split("?");
      const expected = {
        method: "GET",
        path: pathname!,
        query: query ? `?${query}` : "",
        status: 503,
        count: 1,
      };
      const matching = (r: (typeof log.requests)[number]) =>
        r.method === expected.method && r.path === expected.path && r.query === expected.query;
      const beforeResponses = log.responses.length;
      if (route === "archive")
        await visible(c, "archive workspace settled", page.locator(".freshness-status:not([data-state])"));
      const errorsBefore = log.errors.length;
      const requestsBefore = log.requests.length;

      let injected = 0;
      const pattern = f.origin + path;
      const handler = async (route: import("playwright-core").Route) => {
        injected++;
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ error: "fixture unavailable" }),
        });
      };
      await page.route(pattern, handler, { times: 1 });
      try {
        if (route === "archive") await page.getByRole("button", { name: "归档账本", exact: true }).click();
        else await page.locator(`a[href="${route}"]`).first().click();
        await visible(c, "recovery failed resource", page.getByRole("alert"));
        c.assert(
          "one exact injected request",
          injected === 1 && log.requests.slice(requestsBefore).filter(matching).length === 1,
        );
        c.assert(
          "exact HTTP status",
          log.responses
            .slice(beforeResponses)
            .filter(
              (r) =>
                r.path === expected.path &&
                r.status === expected.status &&
                log.requests.some((request) => request.id === r.id && matching(request)),
            ).length === 1,
        );
      } finally {
        await page.unroute(pattern, handler);
      }
      const injectionErrors = log.errors.slice(errorsBefore);
      c.assert(
        "only expected HTTP error",
        injectionErrors.length === 1 &&
          injectionErrors.every((e) => e.kind === "console" && e.category === "HTTP 503"),
      );
      const recoveredFrom = log.errors.length;
      const start = log.requests.length;
      await page.getByRole("button", { name: "重试" }).click();
      const request = await until(async () => log.requests.slice(start).find(matching), Boolean);
      const response = await until(
        async () => log.responses.find((r) => r.id === request?.id && r.status === 200),
        Boolean,
      );
      await visible(
        c,
        "recovery final DOM",
        route === "archive"
          ? page.locator(
              `a[href="/w/alpha/tasks/${(oracle.body as unknown as ArchivedData).archived_tasks[0]!.task_id}"]`,
            )
          : page.getByRole("heading", { name: marker, exact: true }),
      );
      c.assert("recovery no extra errors", log.errors.length === recoveredFrom);
      c.assert(
        "recovery no overflow",
        await page.evaluate(
          () => document.documentElement.scrollWidth === document.documentElement.clientWidth,
        ),
      );
      log.boundary(c, "recovery request scope", requestsBefore, [expected.path]);
      if (route === "archive") await page.getByRole("button", { name: "归档账本", exact: true }).click();
      observations.push({ expected, injected, injectionErrors, response, finalDom: true });
    }
    await log.close();
    c.assert(
      "recovery only three expected console errors",
      log.errors.filter((error) => error.kind !== "requestfailed").length === 3 &&
        log.errors
          .filter((error) => error.kind !== "requestfailed")
          .every((error) => error.kind === "console" && error.category === "HTTP 503"),
    );
    log.assertCancellations(c, "recovery");
  }).finally(checkIntegrity);
}
