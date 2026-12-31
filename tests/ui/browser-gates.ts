import { expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import type { TaskDetail } from "../../ui/src/contracts";
import type { WorkflowData } from "../../ui/src/pipeline/types";
import type { BlueprintData, HomeData, WorkspaceData } from "../../ui/src/telemetry/types";
import { gatesTask, gatesTitle, longGate, shortGate, unknownGate } from "./browser-gate-fixture";
import { boxes, pageWidth, textContrast, tolerance } from "./browser-visual-measure";

const named = { exact: true };
const nodes = ["Spec", "Phase", "Review", "Verify", "Ship"];
const titles = ["Spec & Freeze", "Phases & Checkpoints", "Review", "Verify", "Ship & Gaps"];

async function visible(locator: Locator) {
  await locator.waitFor({ state: "visible" });
}

async function read<T>(page: Page, path: string, ready: (value: T) => boolean): Promise<T> {
  const url = new URL(path, page.url()).href;
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await page.request.get(url);
    expect(response.ok()).toBe(true);
    const value = (await response.json()) as T;
    if (ready(value)) return value;
    await Bun.sleep(100);
  }
  throw new Error("Fixture projection did not converge");
}

function checkFixture(detail: TaskDetail) {
  expect(detail.spec!.freeze_seq).toBeGreaterThan(0);
  const rows = detail.readiness!.attachments;
  expect(rows).toHaveLength(3);
  for (const [wanted, state] of [
    [shortGate, "insufficient"],
    [longGate, "fail"],
  ] as const) {
    const binding = rows.find(({ repo, branch }) => repo === wanted.repo && branch === wanted.branch)!;
    expect(binding.head_sha).toMatch(/^[a-f0-9]{40}$/);
    expect(binding.freeze_seq).toBe(detail.spec!.freeze_seq);
    expect(binding.state).toBe(state);
    expect(binding.result?.missing.length).toBeGreaterThan(0);
  }
  const unavailable = rows.find(
    ({ repo, branch }) => repo === unknownGate.repo && branch === unknownGate.branch,
  )!;
  expect(unavailable.head_sha).toBeNull();
  expect(unavailable.freeze_seq).toBe(detail.spec!.freeze_seq);
  expect(unavailable.reason).toMatch(/\S/);
  const reviewed = detail.stages[1].attachments;
  expect(reviewed.find(({ repo }) => repo === shortGate.repo)?.state).toBe("pass");
  const long = reviewed.find(({ repo }) => repo === longGate.repo)!;
  expect(long.state).toBe("fail");
  expect(long.missing.length).toBeGreaterThan(0);
}

async function checkWidePatch(page: Page) {
  const tree = page.getByRole("navigation", { name: "变更文件目录", ...named });
  await tree.locator('[title="file.txt"]').click();
  await page.getByRole("button", { name: "Split", ...named }).click();
  const patch = page.getByRole("region", { name: "文件补丁", ...named });
  const dimensions = await patch.evaluate((node) => {
    node.scrollLeft = node.scrollWidth;
    return {
      pageWidth: document.documentElement.scrollWidth,
      viewportWidth: document.documentElement.clientWidth,
      patchWidth: node.clientWidth,
      patchScrollWidth: node.scrollWidth,
      patchScrollLeft: node.scrollLeft,
    };
  });
  expect(dimensions.pageWidth).toBe(dimensions.viewportWidth);
  expect(dimensions.patchScrollWidth).toBeGreaterThan(dimensions.patchWidth);
  expect(dimensions.patchScrollLeft).toBeGreaterThan(0);
  console.info("Browser T01 wide patch " + JSON.stringify(dimensions));
}

async function checkTopBar(page: Page, theme: string, narrow: boolean) {
  const bar = page.getByRole("banner");
  const controls = [
    bar.getByRole("link", { name: "Forge Observatory", ...named }),
    bar.getByRole("navigation", { name: "工作台路径", ...named }),
    bar.getByRole("link", { name: "成本与返工", ...named }),
    bar.getByRole("status", { name: "实时连接", ...named }),
    bar.getByRole("button", { name: "显示主题", ...named }),
    bar.getByRole("button", { name: "快速跳转", ...named }),
  ];
  for (const control of controls) await visible(control);
  const [bounds] = await boxes(bar);
  const sizes = await Promise.all(controls.map(async (loc) => (await boxes(loc))[0]));
  await pageWidth(page, {}, "topbar");
  for (const box of sizes) {
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width + tolerance);
    expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height + tolerance);
  }
  if (!narrow) {
    const centers = sizes.map((box) => box.y + box.height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThanOrEqual(2);
  }
  expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe(theme);
}

async function checkDoctor(page: Page, instanceId: string, data: WorkspaceData) {
  const config = page.getByRole("button", { name: "配置与健康", ...named });
  const panel = config.locator("xpath=ancestor::section");
  await visible(panel.locator(".telemetry-health").getByText(data.health.status, named).first());
  await config.click();
  const blueprint = await read<BlueprintData>(
    page,
    `/api/instances/${instanceId}/blueprint`,
    (value) => !value.freshness.stale,
  );
  await visible(panel.getByRole("heading", { name: "Doctor issues", ...named }));
  if (!blueprint.issues.length) await visible(panel.getByText("无诊断问题记录", named));
  for (const issue of blueprint.issues) {
    const expected = issue.message
      .replaceAll(data.instance.root + "/", "[workbench] ")
      .replaceAll(data.instance.root, "[workbench]");
    const row = panel
      .getByRole("listitem")
      .filter({ has: page.getByText(issue.check, named) })
      .filter({ hasText: expected })
      .first();
    await visible(row);
    expect(await row.innerText()).toContain(expected);
    expect(await row.innerText()).not.toContain(data.instance.root);
  }
  await config.click();
}

function section(page: Page, title: string) {
  return page.getByRole("region", { name: title, ...named });
}

async function checkBindingLayout(scope: Locator) {
  const rows = scope.locator(".pipeline-round").filter({ has: scope.page().locator("dl.pipeline-facts") });
  const measurements = await rows.evaluateAll((elements) =>
    elements.map((element) => {
      const bounds = element.getBoundingClientRect();
      const facts = element.querySelector("dl.pipeline-facts")!.getBoundingClientRect();
      const badge = element.querySelector(".state")?.getBoundingClientRect();
      const overlap =
        badge &&
        Math.min(facts.right, badge.right) - Math.max(facts.left, badge.left) > 0.5 &&
        Math.min(facts.bottom, badge.bottom) - Math.max(facts.top, badge.top) > 0.5;
      return {
        overflow: element.scrollWidth - element.clientWidth,
        outside: Math.max(0, facts.right - bounds.right, bounds.left - facts.left),
        overlap: Boolean(overlap),
      };
    }),
  );
  expect(measurements.length).toBeGreaterThan(0);
  for (const sample of measurements) {
    expect(sample.overflow).toBeLessThanOrEqual(tolerance);
    expect(sample.outside).toBeLessThanOrEqual(tolerance);
    expect(sample.overlap).toBe(false);
  }
}

async function checkWorkflow(page: Page, data: WorkflowData, detail: TaskDetail) {
  const header = page.locator(".pipeline-header");
  await visible(header.getByRole("heading", { name: gatesTitle, ...named }));
  await visible(header.getByText(gatesTask, named));
  await visible(header.locator(`[data-state="${detail.readiness!.state}"]`).first());
  for (const attachment of detail.readiness!.attachments) {
    const projected = data.task_repos!.find(
      ({ repo, branch }) => repo === attachment.repo && branch === attachment.branch,
    )!;
    expect(projected.head_sha).toBe(attachment.head_sha);
    expect(projected.freeze_seq).toBe(attachment.freeze_seq);
    const binding = header
      .locator(".pipeline-bindings > div")
      .filter({ has: page.getByText(attachment.repo, named) });
    await visible(binding.getByText(attachment.branch, named));
    await visible(binding.getByText(attachment.head_sha ?? "未知 / 待刷新", named).first());
  }
  await header.getByText("就绪详情", named).click();
  const readiness = header.locator(".pipeline-readiness-detail").first();
  for (const gap of detail.readiness!.missing) await visible(readiness.getByText(gap, named).first());
  for (const entry of detail.readiness!.attachments) {
    const row = readiness.locator(".pipeline-round").filter({ has: page.getByText(entry.repo, named) });
    await visible(row.getByText(entry.branch, named));
    await visible(row.locator(`[data-state="${entry.state}"]`));
    for (const missing of entry.result?.missing ?? []) await visible(row.getByText(missing, named).first());
    if (entry.reason) await visible(row.getByText(entry.reason, named));
    if (entry.result) {
      await row.getByText("完整就绪记录", named).click();
      expect(JSON.parse(await row.locator(".pipeline-json").innerText())).toEqual(entry.result);
    } else expect(await row.getByText("完整就绪记录", named).count()).toBe(0);
  }
  for (const stage of detail.stages) {
    const node = section(page, titles[["spec", "phase", "review", "verify", "ship"].indexOf(stage.id)]);
    const details = node.locator(".pipeline-stage-evidence");
    const summary = details.locator(":scope > summary");
    await visible(summary.locator(`[data-state="${stage.state}"]`));
    await visible(summary.getByText(stage.missing.length + " 项缺口", { exact: false }));
    const initiallyOpen = stage.state === "fail" || stage.state === "insufficient";
    expect(await details.evaluate((element: HTMLDetailsElement) => element.open)).toBe(initiallyOpen);
    if (!initiallyOpen) await summary.click();
    for (const missing of stage.missing) await visible(details.getByText(missing, named).first());
    expect(await details.locator(".pipeline-round").count()).toBe(stage.attachments.length);
    for (const attachment of stage.attachments) {
      const row = details.locator(".pipeline-round").filter({ has: page.getByText(attachment.repo, named) });
      await visible(row.getByText(attachment.branch, named));
      await visible(row.locator(`[data-state="${attachment.state}"]`));
      for (const missing of attachment.missing) await visible(row.getByText(missing, named).first());
    }
  }
  await checkBindingLayout(readiness);
  await checkBindingLayout(section(page, "Review").locator(".pipeline-stage-evidence"));
  expect(data.spec!.freeze_seq).toBe(detail.spec!.freeze_seq);
  await visible(section(page, titles[0]).getByText("FROZEN", named));
  await visible(section(page, titles[0]).getByText(String(data.spec!.freeze_seq), named).first());
  const review = section(page, "Review");
  const reviewed = detail.reviews.find(
    ({ repo, branch }) => repo === shortGate.repo && branch === shortGate.branch,
  )!;
  const group = data.review!.find(
    ({ repo, branch, head_sha }) =>
      repo === reviewed.repo && branch === reviewed.branch && head_sha === reviewed.head_sha,
  )!;
  expect(group.required_roles).toEqual(reviewed.required);
  expect(group.recorded_roles).toEqual(reviewed.recorded);
  const groupPanel = review
    .locator(".pipeline-group")
    .filter({ has: page.getByText(shortGate.repo, named) })
    .first();
  await visible(groupPanel.getByText("quality", named).first());
  await groupPanel.getByText("评审结果", named).click();
  expect(JSON.parse(await groupPanel.locator(".pipeline-json").first().innerText())).toEqual(reviewed.result);
  const historical = detail.milestones.find(({ summary }) => summary === "Historical arm accepted fixture")!;
  await visible(review.getByText(historical.summary!, named));
  const historicalRound = review.locator(".pipeline-round").filter({ hasText: historical.summary! });
  await visible(historicalRound.getByText(historical.sha!, named));
  const evidence = historicalRound.getByRole("button", { name: new RegExp("#" + historical.seq) });
  await visible(evidence);
  expect(await evidence.innerText()).not.toMatch(/· —$/);
  await visible(review.locator('[data-state="fail"]').first());
  expect(detail.verification).toEqual([]);
  expect(detail.delivery).toEqual([]);
  await visible(section(page, "Ship & Gaps").getByText("无回执记录", named));
  for (const missing of data.gaps!.missing ?? [])
    await visible(section(page, "Ship & Gaps").getByText(missing, named).first());
  await textContrast(header.locator(".pipeline-readiness .state"), {}, "readiness");
  await textContrast(review.locator(".state"), {}, "review states");

  const rail = page.getByRole("navigation", { name: "工作流五节点" });
  expect(await rail.getByRole("button").count()).toBe(5);
  const sections = page.locator(".pipeline-sections > section");
  expect(await sections.locator("h2").allTextContents()).toEqual(titles);
  for (const [index, title] of titles.entries()) {
    await rail.getByRole("button", { name: new RegExp(title) }).click();
    const current = sections.nth(index);
    expect(await current.evaluate((node) => node === document.activeElement)).toBe(true);
    await visible(current);
  }
  // A frozen task with an unavailable attachment cannot certify an empty drift list.
  expect(detail.task.status).toBe("OPEN");
  expect(detail.spec!.drift_detected).toBe(false);
  expect(detail.spec!.drifted_files).toEqual([]);
  expect(detail.spec!.drifted_locked_tests).toEqual([]);
  expect(detail.stages.find(({ id }) => id === "spec")?.state).toBe("insufficient");
  expect(data.stages?.find(({ id }) => id === "spec")?.state).toBe("insufficient");
  const specDrift = section(page, titles[0])
    .locator(".pipeline-fact")
    .filter({ has: page.getByText("漂移", named) });
  await visible(specDrift.getByText("未核验", named));
  const full = page.getByText("完整任务证据", named);
  await full.click();
  const fullDrift = page.locator(".spec-meta > span").filter({ hasText: /^漂移/ });
  await visible(fullDrift.getByText("未核验", named));
  expect(await fullDrift.getByText("未发现", named).count()).toBe(0);
  await full.click();
  for (const tab of ["会话", "变更", "文件与事件", "成本"]) {
    await page.getByRole("tab", { name: tab, ...named }).click();
    await visible(page.getByRole("tabpanel", { name: tab, ...named }));
    await visible(page.getByRole("heading", { name: gatesTitle, ...named }));
    if (tab === "变更" && page.viewportSize()?.width === 375) await checkWidePatch(page);
    await page.getByRole("tab", { name: "门禁与进展", ...named }).click();
    await visible(section(page, titles[0]));
    expect(await page.getByRole("dialog").count()).toBe(0);
  }
}

/** Compare the real workspace/workflow projection with its visible five-node view. */
export async function checkBrowserGates(page: Page, theme: string, narrow: boolean) {
  const link = page.getByRole("link", { name: gatesTitle, ...named });
  await visible(link);
  const data = await read<WorkspaceData>(
    page,
    "/api/instances/alpha/workspace",
    (value) => !value.freshness.stale,
  );
  const task = data.active_tasks!.find(({ task_id }) => task_id === gatesTask)!;
  const row = page.getByRole("row").filter({ has: link });
  const stages = row.locator(".telemetry-node");
  expect(await stages.locator(".telemetry-subtle").allTextContents()).toEqual(nodes);
  expect(await stages.locator(".telemetry-signal").allTextContents()).toEqual(
    Object.values(task.nodes!).map((value) => value ?? "未知"),
  );
  await textContrast(stages.locator(".telemetry-signal"), {}, "workspace states");
  await checkTopBar(page, theme, narrow);
  await checkDoctor(page, "alpha", data);
  await link.click();
  const path = "/api/instances/alpha/tasks/" + gatesTask;
  const workflow = await read<WorkflowData>(
    page,
    path + "/workflow",
    (value) => Boolean(value.spec?.freeze_seq) && !value.freshness?.stale,
  );
  const detail = await read<TaskDetail>(page, path, (value) =>
    Boolean(value.spec?.freeze_seq && value.readiness?.attachments.length === 3),
  );
  checkFixture(detail);
  await checkWorkflow(page, workflow, detail);
  await checkTopBar(page, theme, narrow);
  await pageWidth(page, {}, "workflow");
  await page
    .getByRole("banner")
    .getByRole("link", { name: "成本与返工", ...named })
    .click();
  await page.waitForURL("**/w/alpha/cost");
  await checkTopBar(page, theme, narrow);
  await page
    .getByRole("navigation", { name: "工作台路径" })
    .getByRole("link", { name: "工作台", ...named })
    .click();
  await page.locator('a[href="/w/bravo"]').first().click();
  await page.waitForURL("**/w/bravo");
  if (!narrow && theme === "light") {
    const toggle = page.getByRole("button", { name: "显示主题", ...named });
    await toggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    await page.reload();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    expect(await toggle.getAttribute("aria-pressed")).toBe("true");
    await toggle.click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === "light");
  }
}

/** The workflow is always readable; its node jump moves keyboard focus to the corresponding section. */
export async function checkGateInitialStates(page: Page, origin: string, taskId: string) {
  await page.goto(origin + "/w/alpha/tasks/" + taskId);
  const spec = section(page, titles[0]);
  await visible(spec);
  const unfrozen = spec.locator(".pipeline-stage-evidence");
  await visible(unfrozen.locator("summary [data-state=unfrozen]"));
  expect(await unfrozen.getAttribute("open")).toBeNull();
  await unfrozen.locator("summary").click();
  expect(await unfrozen.getAttribute("open")).not.toBeNull();
  const states = { spec: "pass", review: "in_progress", verify: "fail", ship: "insufficient" } as const;
  const path = "/api/instances/alpha/tasks/" + taskId + "/workflow";
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      const response = await route.fetch();
      const data = (await response.json()) as WorkflowData;
      const stages = data.stages?.map((stage) => ({
        ...stage,
        state: states[stage.id],
        missing: states[stage.id] === "pass" ? [] : [states[stage.id] + " gate fixture"],
      }));
      await route.fulfill({
        response,
        json: {
          ...data,
          stages,
          spec: data.spec && { ...data.spec, state: "FROZEN", freeze_seq: 1 },
          ship: data.ship && {
            ...data.ship,
            stage: { state: "insufficient", missing: ["Fixture missing ship evidence"] },
          },
        },
      });
    },
  );
  await page.reload();
  await visible(spec.getByText("FROZEN", named));
  await visible(section(page, "Ship & Gaps").getByText("Fixture missing ship evidence", named));
  for (const [id, state] of Object.entries(states)) {
    const evidence = section(page, titles[["spec", "phase", "review", "verify", "ship"].indexOf(id)]).locator(
      ".pipeline-stage-evidence",
    );
    const summary = evidence.locator("summary");
    await visible(summary.locator(`[data-state="${state}"]`));
    const initiallyOpen = state === "fail" || state === "insufficient";
    expect(await evidence.evaluate((element: HTMLDetailsElement) => element.open)).toBe(initiallyOpen);
    if (!initiallyOpen) await summary.click();
    expect(await evidence.getAttribute("open")).not.toBeNull();
    if (state !== "pass") await visible(evidence.getByText(state + " gate fixture", named));
    await summary.click();
    expect(await evidence.getAttribute("open")).toBeNull();
  }
  for (const title of titles) {
    await page
      .getByRole("navigation", { name: "工作流五节点" })
      .getByRole("button", { name: new RegExp(title) })
      .click();
    const node = section(page, title);
    expect(await node.evaluate((element) => element === document.activeElement)).toBe(true);
  }
}

export async function checkDoctorUnavailableStates(page: Page, origin: string, _root: string) {
  let status = "healthy";
  let online: boolean | null = true;
  let empty = false;
  let reason: string | null = null;
  const transform = (data: HomeData) => ({
    instances: empty
      ? []
      : data.instances.map((entry) =>
          entry.id !== "alpha"
            ? entry
            : {
                ...entry,
                online,
                active_tasks: online === true ? entry.active_tasks : null,
                health: {
                  ...entry.health,
                  status,
                  top_issue: reason ? { level: "warning", check: "Fixture check", message: reason } : null,
                },
              },
        ),
  });
  await page.route(
    (url) => url.pathname === "/api/home",
    async (route) => {
      const response = await route.fetch();
      const value = transform(await response.json());
      await route.fulfill({
        response,
        headers: {
          ...response.headers(),
          "x-forge-binding": value.instances.map((row) => row.binding).join(","),
        },
        json: value,
      });
    },
  );
  await page.goto(origin);
  const alpha = page.locator(".telemetry-instance").filter({ has: page.locator('a[href="/w/alpha"]') });
  const health = alpha.locator(".telemetry-health");
  await visible(health.getByText("healthy", named));
  expect(await health.locator('[data-tone="pass"]').count()).toBe(1);
  online = null;
  status = "unknown";
  await page.reload();
  await visible(health.getByText("unknown", named));
  await visible(alpha.getByText(/工作台暂不可用/));
  expect(await health.locator('[data-tone="pass"]').count()).toBe(0);
  online = true;
  reason = "Fixture registry warning";
  status = "unavailable";
  await page.reload();
  await visible(health.getByText("unavailable", named));
  await visible(health.getByText(reason, { exact: false }));
  await pageWidth(page, {}, "unavailable");
  online = false;
  reason = null;
  await page.reload();
  await visible(alpha.getByText(/工作台离线/));
  await page.locator('a[href="/w/bravo"]').first().click();
  await page.waitForURL("**/w/bravo");
  expect(await page.getByText(/工作台离线/).count()).toBe(0);
  empty = true;
  await page.goto(origin);
  await visible(page.getByText("暂无登记工作台", named));
  await visible(page.getByRole("button", { name: "快速跳转", ...named }));
}
