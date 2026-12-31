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
    const log = traffic(page);
    const observations: Record<string, unknown>[] = [];
    c.observations.recovery = { ...log, observations };
    await page.goto(f.origin + "/");
    await visible(c, "recovery connected global stream", page.locator('[data-connection="connected"]'));
    await visible(c, "recovery initial home", page.locator('a[href="/w/alpha"]'));
    await visible(c, "recovery initial refresh settled", page.locator(".freshness-status:not([data-state])"));
    for (const [path, route, marker] of [
      [primary + "/workspace", "/w/alpha", "alpha"],
      [task + "/workflow", "/w/alpha/tasks/shared-task", "alpha fixture"],
    ]) {
      await ready(f, path);
      const expected = { method: "GET", path, status: 503, count: 1 };
      const errorsBefore = log.errors.length;
      const requestsBefore = log.requests.length;
      const responseBefore = log.responses.length;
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
        await page.locator(`a[href="${route}"]`).first().click();
        await visible(c, "recovery failed resource", page.getByRole("alert"));
        c.assert(
          "one exact injected request",
          injected === 1 &&
            log.requests
              .slice(requestsBefore)
              .filter((r) => r.method === expected.method && r.path === expected.path).length === 1,
        );
        c.assert(
          "exact HTTP status",
          log.responses.slice(responseBefore).filter((r) => r.path === path && r.status === expected.status)
            .length === 1,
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
      const request = await until(
        async () => log.requests.slice(start).find((r) => r.path === path),
        Boolean,
      );
      const response = await until(
        async () => log.responses.find((r) => r.id === request?.id && r.status === 200),
        Boolean,
      );
      await visible(c, "recovery final DOM", page.getByRole("heading", { name: marker, exact: true }));
      c.assert("recovery no extra errors", log.errors.length === recoveredFrom);
      c.assert(
        "recovery no overflow",
        await page.evaluate(
          () => document.documentElement.scrollWidth === document.documentElement.clientWidth,
        ),
      );
      log.boundary(c, "recovery request scope", requestsBefore, [path]);
      observations.push({ expected, injected, injectionErrors, response, finalDom: true });
    }
  }).finally(checkIntegrity);
}
