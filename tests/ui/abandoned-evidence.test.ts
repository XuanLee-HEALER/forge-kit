import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { browserBuild, taskHref } from "./browser-fixture";
import { httpFixture } from "./http-fixture";
import { projectionFixture } from "./projection-fixture";

test("A3 abandoned task history exposes review, verification and delivery records without gate navigation", async () => {
  const f = httpFixture();
  const build = browserBuild();
  const id = "abandoned-evidence";
  const instance = "history";
  try {
    const w = projectionFixture(f, instance);
    w.open(id);
    const round = w.freeze(id);
    w.evidence(id, round);
    w.sync(id);
    w.ledger.abandonTask({ task_id: id, reason: "Superseded fixture" });
    f.registry();
    await build.prepare();
    const browser = await build.launch();
    try {
      const server = f.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.goto(`http://127.0.0.1:${server.port}` + taskHref(instance, id));
      const exact = { exact: true };
      const history = page
        .locator("section")
        .filter({ has: page.getByRole("heading", { name: "历史记录", ...exact }) });
      await history.waitFor();
      expect(await page.getByRole("navigation", { name: "四阶段门禁进度" }).count()).toBe(0);
      await history.getByText("评审记录", exact).click();
      await history.getByText("评审结果", exact).click();
      await history.getByText(/Fixture review/).waitFor();
      await history.getByText("验证记录", exact).click();
      await history.getByText("Fixture verification", exact).waitFor();
      await history.getByText("交付记录", exact).click();
      await history.getByRole("row").filter({ hasText: "push" }).waitFor();
    } finally {
      await browser.close();
    }
  } finally {
    await f.close();
    build.cleanup();
  }
}, 60_000);
