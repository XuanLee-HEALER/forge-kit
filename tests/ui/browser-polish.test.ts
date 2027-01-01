import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { renameSync } from "node:fs";
import type { Browser, Locator, Page, Request, Route } from "playwright-core";
import { childSession, cipherSecret, mainSession, primaryTask } from "./browser-content";
import {
  browserBuild,
  browserFixture,
  observeBrowser,
  requestAfter,
  sessionUrl,
  taskHref,
} from "./browser-fixture";
import {
  artifactFile,
  countedAnswer,
  type FixtureImage,
  finalDiff,
  finalMarkdown,
  holdArtifact,
  lastChange,
  lastFile,
  lastSession,
  layoutRecords,
  longPath,
  makeImages,
  otherTask,
  seedLongPanels,
  toolCommand,
  wheelDocument,
} from "./browser-polish-fixture";
import { advance } from "./browser-snapshot-fixture";
import {
  type Evidence,
  keyboardOutline,
  pageWidth,
  scrollToEnd,
  settled,
  textContrast,
} from "./browser-visual-measure";
import { taskPath, writeFixtureFile } from "./http-fixture";
import { message, noMarkers, rolloutBody } from "./session-fixture";

const build = browserBuild();
let browser: Browser;
const exact = { exact: true };
const button = (at: Locator | Page, name: string) => at.getByRole("button", { name, ...exact });
const tab = (page: Page, name: string) => page.getByRole("tab", { name, ...exact });
const text = (at: Locator | Page, value: string) => at.getByText(value, exact);
const fileTree = (page: Page) => page.getByRole("navigation", { name: "任务文件", ...exact });
const preview = (page: Page) => page.locator(".file-preview");
const image = (page: Page) => preview(page).getByRole("img");
const status = (page: Page) => page.locator('.connection[data-connection="connected"]');
const dimensions = ({ width, height }: FixtureImage) => new RegExp(`\\b${width}\\s*[×x]\\s*${height}\\b`);
const taskApi = taskPath("alpha", primaryTask);
const paths = (traffic: ReturnType<typeof observeBrowser>, suffix: string) =>
  traffic.paths.filter(({ pathname }) => pathname.endsWith(suffix));

beforeAll(async () => {
  await build.prepare();
  browser = await build.launch();
  console.info(`Forge Observatory ${currentVersion} Google Chrome ` + browser.version());
}, 30_000);
afterAll(async () => {
  try {
    await browser?.close();
  } finally {
    build.cleanup();
  }
});

async function openFiles(page: Page) {
  await tab(page, "文件与事件").click();
  const tree = fileTree(page);
  if (!(await tree.isVisible())) await button(page, "规格与运行文件").click();
  await tree.waitFor();
}

async function activateByKeyboard(control: Locator, evidence: Evidence, label: string, key = "Enter") {
  await control.scrollIntoViewIfNeeded();
  await control.focus();
  await control.page().keyboard.press("Shift+Tab");
  await control.page().keyboard.press("Tab");
  await keyboardOutline(control, evidence, label);
  await control.page().keyboard.press(key);
}

async function treeTail(tree: Locator, label: string, file: string) {
  const group = tree.getByText(label, exact).locator("..");
  const branch = group.getByText("long", exact);
  await branch.click();
  return group.getByRole("button", { name: file, ...exact });
}

async function sessionChecks(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
  evidence: Evidence,
) {
  await tab(page, "会话").click();
  const sidebar = page.getByRole("region", { name: "会话树", ...exact });
  await text(sidebar, lastSession).waitFor();
  expect(traffic.transcripts()).toHaveLength(0);
  await wheelDocument(page, sidebar);
  await activateByKeyboard(
    sidebar.getByRole("button", { name: new RegExp(lastSession) }),
    evidence,
    "last session",
  );
  await text(page, "Long tree branch 29").waitFor();
  await sidebar.getByRole("button", { name: new RegExp(childSession) }).click();

  const inspector = page.locator(".session-inspector");
  const structured = inspector.getByLabel("结构化转录");
  const tool = structured.locator("details").filter({ hasText: toolCommand });
  const sum = tool.locator("summary");
  const answer = structured.locator("article").filter({ hasText: countedAnswer });
  const marks = [text(sum, "推理 ×2"), text(answer.locator("header"), "推理")] as const;
  async function badge(target: Locator, count: number) {
    await target.waitFor();
    const label = new RegExp(`${count}\\s*条.*加密`);
    const badgeNode = target.locator("..");
    expect(await badgeNode.getAttribute("title")).toMatch(label);
    const name = await badgeNode.getAttribute("aria-label");
    expect(name ?? (await badgeNode.ariaSnapshot())).toMatch(label);
    const [sample] = await textContrast(target, evidence, "reasoning count " + count);
    expect(sample.contrast).toBeGreaterThanOrEqual(4.5);
  }
  await badge(marks[0], 2);
  await badge(marks[1], 1);
  for (const plain of ["Fixture question without reasoning", "Fixture answer without reasoning"]) {
    const header = structured.locator("article").filter({ hasText: plain }).locator("header");
    expect(await header.getByText(/^推理/).count()).toBe(0);
  }
  expect(await text(structured, "加密内容已隐藏。").count()).toBe(0);
  await text(inspector, "当前会话有 3 条加密记录，已隐藏密文。").waitFor();
  noMarkers((await page.locator("body").textContent()) ?? "", [cipherSecret]);
  expect(traffic.transcripts().filter(({ searchParams }) => searchParams.has("cursor"))).toHaveLength(0);
  expect(await tool.getAttribute("open")).toBeNull();
  await activateByKeyboard(sum, evidence, "tool summary", "Space");
  await tool.getByText(/Fixture end of tool output/).waitFor();
  await wheelDocument(page, tool.locator(".transcript-details"));
  await wheelDocument(page, page.locator(".session-detail"));
  await pageWidth(page, evidence, "sessions width");
  await badge(marks[0], 2);

  const transcript = sessionUrl(childSession);
  const next = button(inspector, "下一页");
  const previous = button(inspector, "上一页");
  const nextRequest = () =>
    requestAfter(
      page,
      transcript,
      () => activateByKeyboard(next, evidence, "transcript next"),
      (q) => q.has("cursor"),
    );
  await nextRequest();
  await text(inspector, "第 2 页").waitFor();
  await text(inspector, "Fixture paged answer 34").waitFor();
  expect(await structured.getByText(/^推理/).count()).toBe(0);
  await previous.click();
  await badge(marks[0], 2);
  await badge(marks[1], 1);
  await button(inspector, "工具").click();
  await badge(marks[0], 2);
  expect(await answer.count()).toBe(0);
  await button(inspector, "对话").click();
  await badge(marks[1], 1);
  expect(await tool.count()).toBe(0);
  await button(inspector, "Raw JSONL").click();
  await inspector
    .getByLabel("Raw JSONL 转录")
    .getByText("[Encrypted content omitted]", exact)
    .first()
    .waitFor();
  noMarkers((await page.locator("body").textContent()) ?? "", [cipherSecret]);

  // S05 reuses the inode replacement scenario at the structured view's cursor controls.
  await button(inspector, "结构化视图").click();
  const allStructured = (url: URL) =>
    url.pathname === transcript &&
    url.searchParams.get("view") === "structured" &&
    !url.searchParams.has("kind");
  const firstPage = (url: URL) => allStructured(url) && !url.searchParams.has("cursor");
  const firstReply = page.waitForResponse((response) => firstPage(new URL(response.url())));
  await button(inspector, "全部").click();
  expect((await firstReply).status()).toBe(200);
  await badge(marks[0], 2);
  await text(inspector, "第 1 页").waitFor();
  await settled(page);
  // Replace the file only after Chrome issues the next-page request with its selected snapshot's cursor.
  const replacement = fixture.child + ".next";
  const replacementMarker = "Fixture replacement first-page question";
  writeFixtureFile(
    replacement,
    rolloutBody(
      childSession,
      [layoutRecords[0], message(2, "user", replacementMarker), ...layoutRecords.slice(2)],
      {
        parent: mainSession,
        role: "implementer",
      },
    ),
  );
  const cursorPage = (url: URL) => allStructured(url) && url.searchParams.has("cursor");
  const staleReply = Promise.withResolvers<{ request: Request; status: number }>();
  await page.route(
    cursorPage,
    async (route) => {
      try {
        renameSync(replacement, fixture.child);
        // A live notice can abort Chrome's in-flight request. Capture the actual upstream
        // response for this intercepted request, then deliver that same response to Chrome.
        const response = await route.fetch({ timeout: 7000, maxRedirects: 0 });
        await route.fulfill({ response });
        staleReply.resolve({ request: route.request(), status: response.status() });
      } catch (error) {
        staleReply.reject(error);
      }
    },
    { times: 1 },
  );
  const [stale, reply] = await Promise.all([nextRequest(), staleReply.promise]);
  expect(reply.request).toBe(stale);
  expect(reply.status).toBe(400);
  await text(inspector, "转录分页已失效，请从首页重新加载。").waitFor();
  const reloadReply = page.waitForResponse((response) => firstPage(new URL(response.url())));
  await activateByKeyboard(button(inspector, "从首页重新加载"), evidence, "transcript retry");
  expect((await reloadReply).status()).toBe(200);
  await text(inspector, replacementMarker).waitFor();
  await text(inspector, "第 1 页").waitFor();
  await badge(marks[0], 2);
  await badge(marks[1], 1);
  await nextRequest();
  await text(inspector, "Fixture paged answer 34").waitFor();
}

async function longFilesAndDiff(page: Page, traffic: ReturnType<typeof observeBrowser>, evidence: Evidence) {
  expect(paths(traffic, "/changes")).toHaveLength(0);
  await tab(page, "变更").click();
  const changes = page.getByRole("navigation", { name: "变更文件目录", ...exact });
  await text(changes, "fixtures").click();
  expect(paths(traffic, "/diff")).toHaveLength(0);
  await wheelDocument(page, changes);
  const last = changes.getByRole("button", { name: new RegExp(lastChange.replace(".", "\\.")) });
  await activateByKeyboard(last, evidence, "last change");
  const diff = page.getByRole("region", { name: "文件补丁", ...exact });
  await diff.getByText(finalDiff).waitFor();
  await wheelDocument(page, diff);
  await wheelDocument(page, page.locator(".change-detail"));
  await scrollToEnd(diff, evidence, "diff horizontal");
  const declaration = await diff.evaluate((node) => {
    for (const sheet of document.styleSheets) {
      for (const item of sheet.cssRules) {
        if (item instanceof CSSStyleRule && item.selectorText === ".diff-scroll") {
          if (item.style.overflowX) return [item.style.overflowX, item.style.overflowY];
        }
      }
    }
    return [getComputedStyle(node).overflowX];
  });
  expect(declaration).toEqual(["auto", "visible"]);
  await pageWidth(page, evidence, "diff width");

  expect(paths(traffic, "/artifacts")).toHaveLength(0);
  await openFiles(page);
  const files = fileTree(page);
  const spec = await treeTail(files, "specs/", lastFile);
  const run = await treeTail(files, "runs/", lastFile);
  expect(paths(traffic, "/artifact")).toHaveLength(0);
  await wheelDocument(page, files);
  await activateByKeyboard(spec, evidence, "last spec file");
  await text(preview(page), "Fixture last spec").waitFor();
  await activateByKeyboard(run, evidence, "last run file");
  await text(preview(page), "Fixture last run").waitFor();
  await button(files, longPath).click();
  const markdown = preview(page).locator(".markdown-view");
  const end = text(markdown, finalMarkdown);
  await end.scrollIntoViewIfNeeded();
  expect(await end.evaluate((node) => node.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
  await wheelDocument(page, preview(page));
  await scrollToEnd(markdown.locator("pre"), evidence, "wide code scroll");
  await scrollToEnd(markdown.getByRole("region", { name: "Markdown 表格" }), evidence, "wide table scroll");
  await pageWidth(page, evidence, "long files width");
}

async function loadedImage(page: Page, expected: FixtureImage) {
  const shown = image(page);
  await shown.waitFor();
  await page.waitForFunction(
    ({ width, height }) => {
      const current = document.querySelector<HTMLImageElement>(".file-preview img");
      return current?.complete && current.naturalWidth === width && current.naturalHeight === height;
    },
    { width: expected.width, height: expected.height },
  );
  const header = preview(page).locator(".file-preview-header");
  await header.getByText(dimensions(expected)).waitFor();
  await text(header, expected.name).waitFor();
  const metadata = await header.innerText();
  expect(metadata).toMatch(
    expected.mime === "image/jpeg" ? /jpe?g/i : expected.mime === "image/png" ? /png/i : /webp/i,
  );
  // The fixture has an independently measured encoded size. Accept bytes or a displayed binary kilobyte value.
  const size = expected.bytes.length;
  const measurement = metadata.match(/([\d.,]+)\s*(Ki?B|B|字节)/i);
  expect(measurement, metadata).not.toBeNull();
  const [, rawValue, unit] = measurement!;
  const value = Number(rawValue.replaceAll(",", ""));
  if (/^ki?b$/i.test(unit)) {
    const decimals = rawValue.split(".")[1]?.length ?? 0;
    expect(Math.abs(value - size / 1024)).toBeLessThanOrEqual(0.5 * 10 ** -decimals + 0.001);
  } else {
    expect(value).toBe(size);
  }
  await preview(page)
    .getByRole("img", { name: expected.name, ...exact })
    .waitFor();
  const sampled = await shown.evaluate((node: HTMLImageElement) => {
    const canvas = Object.assign(document.createElement("canvas"), { width: 1, height: 1 });
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(node, 0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data).slice(0, 3);
  });
  const expectedColor = [1, 3, 5].map((i) => Number.parseInt(expected.color.slice(i, i + 2), 16));
  for (const [index, allowed] of expectedColor.entries())
    expect(Math.abs(sampled[index] - allowed)).toBeLessThanOrEqual(5);
}

async function artifactGone(page: Page, old: FixtureImage, keepImages = false) {
  if (!keepImages) expect(await image(page).count()).toBe(0);
  expect(await preview(page).getByText(dimensions(old)).count()).toBe(0);
  expect(await preview(page).getByRole("alert").count()).toBe(0);
}

async function imageSuccess(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
  samples: FixtureImage[],
  evidence: Evidence,
) {
  const document = await page.goto(fixture.origin + taskHref("alpha"));
  expect(document?.headers()["content-security-policy"]).toBe(
    "default-src 'self'; img-src 'self' data:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  );
  await status(page).waitFor();
  await settled(page);
  expect(paths(traffic, "/artifacts")).toHaveLength(0);
  await openFiles(page);
  expect(paths(traffic, "/artifacts").length).toBeGreaterThan(0);
  expect(paths(traffic, "/artifact-media")).toHaveLength(0);
  for (const sample of samples.slice(0, 3)) {
    const before = paths(traffic, "/artifact-media").length;
    await button(fileTree(page), sample.name).click();
    await loadedImage(page, sample);
    const media = paths(traffic, "/artifact-media").slice(before);
    expect(media.length).toBeGreaterThan(0);
    for (const url of media) {
      expect([url.origin, url.pathname, url.searchParams.get("scope"), url.searchParams.get("path")]).toEqual(
        [fixture.origin, taskApi + "/artifact-media", "spec", sample.name],
      );
    }
    const box = await image(page).evaluate((node: HTMLImageElement) => {
      const img = node.getBoundingClientRect();
      const canvas = node.parentElement!.getBoundingClientRect();
      return {
        width: img.width,
        height: img.height,
        canvasWidth: canvas.width,
        left: img.left - canvas.left,
        right: canvas.right - img.right,
      };
    });
    expect(box.width).toBeLessThanOrEqual(box.canvasWidth + 1);
    expect(box.height).toBeCloseTo((box.width * sample.height) / sample.width, 0);
    if (sample.width < box.canvasWidth) {
      expect(box.left).toBeGreaterThan(1);
      expect(Math.abs(box.left - box.right)).toBeLessThanOrEqual(1);
    } else {
      expect(box.width).toBeLessThan(sample.width);
    }
    await pageWidth(page, evidence, sample.name + " width");
  }
  await button(fileTree(page), "guide.md").click();
  await preview(page)
    .getByRole("heading", { name: "Heading 1", ...exact })
    .waitFor();
  expect(await preview(page).getByText("bold fixture", exact).count()).toBe(1);
  await artifactGone(page, samples[2]);
  await button(fileTree(page), "unsafe.svg").click();
  const svgSource = preview(page).locator("pre");
  await svgSource.getByText(/__fixtureSvgExecuted/).waitFor();
  expect(await preview(page).locator("svg, script, object, iframe, img").count()).toBe(0);
  expect(await page.evaluate(() => Object.hasOwn(window, "__fixtureSvgExecuted"))).toBe(false);
  expect(paths(traffic, "/unrequested-svg.png")).toHaveLength(0);
}

async function imageFailure(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  samples: FixtureImage[],
  evidence: Evidence,
) {
  const [png, webp, jpg, repaired] = samples;
  const file = (name: string) => artifactFile(fixture, "alpha", primaryTask, name);
  const alert = preview(page).getByRole("alert");
  const failed = button(alert, "重试");
  const networkUrl = (url: URL) =>
    url.pathname === taskApi + "/artifact-media" && url.searchParams.get("path") === jpg.name;

  await button(fileTree(page), png.name).click();
  await alert.waitFor();
  evidence.oversizeFailure = await alert.innerText();
  expect(evidence.oversizeFailure).toMatch(/10\s*MiB|过大|超[过出].*上限|too large/i);
  writeFixtureFile(file(png.name), repaired.bytes);
  await activateByKeyboard(failed, evidence, "oversize retry");
  await loadedImage(page, repaired);

  await button(fileTree(page), webp.name).click();
  await alert.waitFor();
  evidence.decodeFailure = await alert.innerText();
  expect(evidence.decodeFailure).toMatch(/解码|损坏|decod/i);
  writeFixtureFile(file(webp.name), webp.bytes);
  await activateByKeyboard(failed, evidence, "decode retry");
  await loadedImage(page, webp);

  // Metadata refreshes can request the media again while the keyboard is moving
  // to Retry. Keep the network failure active until the actual Retry activation.
  await page.evaluate(() => {
    Object.assign(globalThis, { fixtureMediaRetry: false });
    document.addEventListener(
      "click",
      (event) => {
        if (
          event.target instanceof Element &&
          event.target.closest(".file-preview [role=alert] button")?.textContent?.trim() === "重试"
        ) {
          Object.assign(globalThis, { fixtureMediaRetry: true });
        }
      },
      { capture: true },
    );
  });
  const failNetwork = async (route: Route) => {
    if (await page.evaluate(() => Reflect.get(globalThis, "fixtureMediaRetry"))) await route.continue();
    else await route.abort("failed");
  };
  await page.route(networkUrl, failNetwork);
  await button(fileTree(page), jpg.name).click();
  await alert.waitFor();
  evidence.networkFailure = await alert.innerText();
  expect(evidence.networkFailure).toMatch(/加载|请求|网络|无法读取|failed|load/i);
  await button(fileTree(page), "guide.md").click();
  await preview(page)
    .getByRole("heading", { name: "Heading 1", ...exact })
    .waitFor();
  await artifactGone(page, webp);
  await button(fileTree(page), jpg.name).click();
  await failed.waitFor();
  await activateByKeyboard(failed, evidence, "media retry");
  await loadedImage(page, jpg);
  await page.unroute(networkUrl, failNetwork);

  await status(page).waitFor();
  const delayed = await holdArtifact(page, fixture, "artifact", "alpha", primaryTask, jpg.name);
  const monitor = await page.evaluateHandle(({ width, height }) => {
    const states: string[] = [];
    const sample = () => {
      const host = document.querySelector(".file-preview");
      const current = host?.querySelector("img");
      if (!current?.complete || current.naturalWidth !== width || current.naturalHeight !== height)
        states.push("missing image");
      if (host?.querySelector(".loading-note,[role=alert]")) states.push("loading or error");
    };
    const observer = new MutationObserver(sample);
    observer.observe(document.body, { childList: true, attributes: true, subtree: true });
    sample();
    return { observer, states };
  }, jpg);
  try {
    advance(fixture, fixture.alpha.path, primaryTask, "Fixture same-resource refresh");
    expect(await delayed.status()).toBe(200);
    await settled(page);
    await loadedImage(page, jpg);
    await delayed.release();
    await page.getByRole("heading", { name: "Fixture same-resource refresh", ...exact }).waitFor();
    await settled(page);
    expect(
      await monitor.evaluate(({ observer, states }) => {
        observer.disconnect();
        return states;
      }),
    ).toEqual([]);
  } finally {
    await delayed.close();
    await monitor.dispose();
  }
}

async function browseTask(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  instance: string,
  task: string,
) {
  const href = taskHref(instance, task) + "?tab=artifacts";
  // Dispatch a real SPA history event and keep delayed callbacks in the same document.
  await page.evaluate((url) => {
    history.pushState(null, "", url);
    dispatchEvent(new PopStateEvent("popstate"));
  }, href);
  await page.waitForURL(fixture.origin + href);
  await openFiles(page);
}

async function imageIsolation(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  samples: FixtureImage[],
) {
  const [png, webp, , , taskImage, instanceImage] = samples;
  const pick = (name: string) => button(fileTree(page), name).click();
  const old = await holdArtifact(page, fixture, "artifact-media", "alpha", primaryTask, png.name);
  try {
    await pick(png.name);
    expect(await old.status()).toBe(200);
    await pick(webp.name);
    await loadedImage(page, webp);
    await old.release();
    await settled(page);
    await loadedImage(page, webp);
    await artifactGone(page, png, true);
  } finally {
    await old.close();
  }

  const staleName = "stale.png";
  const stale = await holdArtifact(page, fixture, "artifact", "alpha", primaryTask, staleName);
  try {
    await pick(staleName);
    expect(await stale.status()).toBe(400);
    await pick("guide.md");
    await preview(page)
      .getByRole("heading", { name: "Heading 1", ...exact })
      .waitFor();
    await stale.release();
    await settled(page);
    await artifactGone(page, png);
  } finally {
    await stale.close();
  }

  await pick(png.name);
  await loadedImage(page, png);
  for (const [instance, task, current, previousTask, previous] of [
    ["alpha", otherTask, taskImage, primaryTask, png],
    ["bravo", primaryTask, instanceImage, otherTask, taskImage],
  ] as const) {
    const prior = await holdArtifact(page, fixture, "artifact", "alpha", previousTask, png.name);
    const delayed = await holdArtifact(page, fixture, "artifact", instance, task, png.name);
    try {
      await status(page).waitFor();
      advance(fixture, fixture.alpha.path, previousTask, "Fixture prior selection refresh " + previousTask);
      expect(await prior.status()).toBe(200);
      await loadedImage(page, previous);
      await browseTask(page, fixture, instance, task);
      await artifactGone(page, previous);
      await pick(png.name);
      expect(await delayed.status()).toBe(200);
      await artifactGone(page, previous);
      expect(await preview(page).locator(".file-preview-header").count()).toBe(0);
      await delayed.release();
      await loadedImage(page, current);
      await prior.release();
      await settled(page);
      await loadedImage(page, current);
      await artifactGone(page, previous, true);
    } finally {
      await prior.close();
      await delayed.close();
    }
  }

  await status(page).waitFor();
  const revoked = await holdArtifact(page, fixture, "artifact", "bravo", primaryTask, png.name);
  try {
    advance(fixture, fixture.bravo.path, primaryTask, "Fixture before registry revocation");
    expect(await revoked.status()).toBe(200);
    await loadedImage(page, instanceImage);
    fixture.registry(fixture.entries.filter((entry) => entry.id !== "bravo"));
    await page.getByRole("alert").first().waitFor();
    expect(await page.locator(".file-preview").count()).toBe(0);
    expect(await preview(page).count()).toBe(0);
    await artifactGone(page, instanceImage);
    await revoked.release();
    await settled(page);
    await artifactGone(page, instanceImage);
  } finally {
    await revoked.close();
  }
}

for (const theme of ["light", "dark"] as const) {
  for (const width of [1440, 375]) {
    for (const suite of ["B01–B02, S05", "B03–B05"] as const) {
      test(`Chrome v${currentVersion} ${suite} · ${theme} ${width}px`, async () => {
        const fixture = browserFixture(build.dist, { localGit: suite === "B01–B02, S05" });
        const context = await browser.newContext({ viewport: { width, height: 900 }, colorScheme: theme });
        await context.addInitScript((value) => {
          if (location.protocol === "http:") localStorage.setItem("forge-ui-theme", value);
        }, theme);
        const page = await context.newPage();
        page.setDefaultTimeout(7000);
        const traffic = observeBrowser(page);
        const evidence: Evidence = {};
        try {
          if (suite === "B01–B02, S05") {
            seedLongPanels(fixture);
            await fixture.start();
            await page.goto(fixture.origin + taskHref("alpha"));
            await page.waitForFunction((mode) => document.documentElement.dataset.theme === mode, theme);
            await sessionChecks(page, fixture, traffic, evidence);
            await longFilesAndDiff(page, traffic, evidence);
          } else {
            const samples = await makeImages(page);
            const [png, webp, jpg, , otherImage, bravoImage] = samples;
            const write = (name: string, bytes: Buffer | string) =>
              writeFixtureFile(artifactFile(fixture, "alpha", primaryTask, name), bytes);
            for (const sample of [png, webp, jpg]) write(sample.name, sample.bytes);
            write(
              "unsafe.svg",
              '<svg xmlns="http://www.w3.org/2000/svg"><script>window.__fixtureSvgExecuted=true</script><image href="/unrequested-svg.png"/></svg>',
            );
            write("stale.png", "Not a PNG");
            writeFixtureFile(artifactFile(fixture, "alpha", otherTask, png.name), otherImage.bytes);
            writeFixtureFile(artifactFile(fixture, "bravo", primaryTask, png.name), bravoImage.bytes);
            await fixture.start();
            await imageSuccess(page, fixture, traffic, samples, evidence);
            await page.waitForFunction((mode) => document.documentElement.dataset.theme === mode, theme);
            await button(fileTree(page), "guide.md").click();
            const oversized = Buffer.alloc(10 * 1024 * 1024 + 1);
            png.bytes.copy(oversized);
            write(png.name, oversized);
            write(webp.name, webp.bytes.subarray(0, 16));
            await imageFailure(page, fixture, samples, evidence);
            write(png.name, png.bytes);
            await imageIsolation(page, fixture, samples);
          }
          expect(traffic.errors).toEqual([]);
          expect([...traffic.methods]).toEqual(["GET"]);
          console.info(`Chrome v${currentVersion} ` + JSON.stringify({ suite, theme, width, evidence }));
        } finally {
          await context.close();
          await fixture.close();
        }
      }, 75_000);
    }
  }
}
