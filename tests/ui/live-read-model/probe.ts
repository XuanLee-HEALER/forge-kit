import { chromium } from "playwright-core";
import { type Lease, fixture, paths, subscribe, until } from "./harness";

/** Discover actual candidate routes and static navigation before stage assertions. */
export async function candidateProbe(lease: Lease) {
  const f = fixture(lease, "stage-probe");
  f.workspace("alpha");
  const observations: Record<string, unknown> = {};
  try {
    await f.start();
    for (const path of [
      "/api/health",
      "/api/instances",
      ...paths,
      "/api/instances/alpha/overview",
      "/api/instances/alpha/tasks/shared-task",
    ]) {
      const response = await f.exchange(path);
      observations[path] = {
        status: response.status,
        binding: Boolean(response.binding),
        keys: Object.keys(response.body),
      };
    }
    const stream = await subscribe(f);
    try {
      const connected = await stream.next("connected");
      observations.sse = {
        connected: Boolean(connected),
        heartbeat: Boolean(await stream.next("heartbeat")),
      };
    } finally {
      await stream.close();
    }
    const browser = await chromium.launch({
      executablePath:
        process.env.FORGE_BROWSER_EXECUTABLE ??
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      env: f.env,
      args: ["--no-proxy-server"],
    });
    try {
      const page = await browser.newPage();
      await page.goto(f.origin);
      // The registered workspace is selected automatically from the root route.
      await page.waitForURL(f.origin + "/w/alpha");
      observations.home = { redirectedToWorkspace: true };
      const task = page.locator('a[href="/w/alpha/tasks/shared-task"]').first();
      await task.waitFor();
      observations.workspace = { taskLink: await task.count() };
      await task.click();
      await until(
        async () => page.getByText("alpha fixture", { exact: true }).count(),
        (count) => count > 0,
      );
      observations.task = { fixtureTitle: true };
    } finally {
      await browser.close();
    }
    return observations;
  } finally {
    await f.stop();
  }
}
