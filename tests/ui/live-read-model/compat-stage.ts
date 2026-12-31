import { join } from "node:path";
import { chromium } from "playwright-core";
import { type Checks, type Fixture, file, paths, primary, subscribe, task, until } from "./harness";
import { fields } from "./readmodel-stage";

export async function compatStage(f: Fixture, c: Checks) {
  const alpha = f.workspace("alpha", 3);
  f.attach(alpha.path);
  f.workspace("beta");
  file(join(alpha.path, ".workbench/specs/shared-task/fixture.txt"), "Fixture artifact");
  await f.start();
  try {
    for (const path of ["/api/health", "/api/instances", primary + "/overview", task]) {
      const result = await until(
        () => f.exchange(path),
        (result) => result.status === 200,
      );
      c.assert("C01 " + path, result.status === 200);
      c.observations[path] = {
        status: result.status,
        keys: Object.keys(result.body),
        binding: Boolean(result.binding),
        ms: result.ms,
      };
    }
    for (const [path, keys] of [
      [primary + "/overview", ["instance", "doctor", "attention", "active_tasks", "archived_tasks"]],
      [
        task,
        ["task", "task_repos", "spec", "readiness", "reviews", "verification", "milestones", "approvals"],
      ],
    ] as const) {
      c.assert("C01 legacy keys " + path, fields((await f.exchange(path)).body, keys));
    }
    for (const path of [
      primary + "/cost",
      task + "/cost",
      task + "/changes?repo=app",
      task + "/diff?repo=app&path=file.txt",
      task + "/artifacts",
      task + "/artifact?scope=spec&path=fixture.txt",
      task + "/events",
      task + "/verify-chain",
      task + "/sessions",
    ]) {
      await c.case("C02 " + path, async () => {
        const result = await f.exchange(path);
        c.assert("C02 route " + path, result.status === 200);
        c.observations[path] = { status: result.status, keys: Object.keys(result.body) };
      });
    }
    for (const path of paths) {
      const bad = await f.exchange(path + "?unexpected=1");
      c.assert("C04 unknown params " + path, bad.status === 400);
      const method = await f.exchange(path, { method: "POST" });
      c.assert("C04 method " + path, method.status === 405);
      const origin = await f.exchange(path, { headers: { Origin: "https://fixture.invalid" } });
      c.assert("C04 origin " + path, origin.status === 403);
    }
    const stream = await subscribe(f, "?instance=alpha&task=shared-task");
    try {
      await stream.next("connected");
      await stream.next("heartbeat");
      const index = stream.frames.length;
      c.assert("C03 independent task writer", f.writer(alpha.path, "other-task").code === 0);
      const milestone = await stream.next("ledger.milestone", index);
      c.assert("C03 receives cross-task ledger milestone", Boolean(milestone?.id));
      const reconnect = await subscribe(f, "?instance=alpha&task=shared-task", "unknown.0");
      try {
        await reconnect.next("snapshot.required");
      } finally {
        await reconnect.close();
      }
    } finally {
      await stream.close();
    }
    await c.case("C02 built static browser", async () => {
      const browser = await chromium.launch({
        executablePath:
          process.env.FORGE_BROWSER_EXECUTABLE ??
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        env: f.env,
        args: ["--no-proxy-server"],
      });
      try {
        const page = await browser.newPage();
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.name));
        await page.goto(f.origin);
        const workspaceLink = page.locator('a[href="/w/alpha"]').first();
        await workspaceLink.waitFor();
        await workspaceLink.click();
        const active = page.locator('a[href="/w/alpha/tasks/shared-task"]').first();
        await active.waitFor();
        await active.click();
        await page.getByText("alpha fixture", { exact: true }).first().waitFor();
        for (const tab of ["sessions", "artifacts"]) {
          await page.goto(f.origin + "/w/alpha/tasks/shared-task?tab=" + tab);
          await page.getByText("alpha fixture", { exact: true }).first().waitFor();
        }
        await page.goto(f.origin + "/w/alpha/cost");
        await page.locator(".cost-windows").waitFor();
        c.assert("C02 browser no fatal errors", errors.length === 0);
        c.observations.browser = {
          errors,
          routes: ["home", "workspace", "task", "sessions", "artifacts", "cost"],
        };
      } finally {
        await browser.close();
      }
    });
  } finally {
    await f.stop();
  }
  c.incomplete.push(
    "C01 full baseline parity; C02 media/transcript and route parameters; C03 replay and revocation; C04 socket authority matrix; C05 privacy markers require contract evidence; C06 contract suite",
  );
}
