import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext, Locator, Page, Response } from "playwright-core";
import type { SessionList } from "../../ui/src/contracts";
import { projectMarkdown } from "../../src/ui/markdown/project";
import iconBaseline from "../fixtures/observatory-icons-v0121.json";
import { tokenCount, tokens } from "../helpers/audit-cli";
import { checkEventTargets, checkSpecTargets, seedArtifactTargets } from "./browser-artifact-targets";
import {
  allowedLinks,
  archiveTask,
  blockedLinks,
  childSession,
  cipherSecret,
  embeddingMarker,
  fileSecret,
  mainSession,
  markdown,
  missingSession,
  outputSecret,
  primaryTask,
  toolSecret,
  unknownSession,
} from "./browser-content";
import {
  browserBuild,
  browserFixture,
  childRecords,
  observeBrowser,
  requestAfter,
  sessionUrl,
  taskHref,
} from "./browser-fixture";
import { checkTabHistory, checkTabRequestBoundaries, holdTabStream } from "./browser-focused-tabs";
import { seedBrowserGates } from "./browser-gate-fixture";
import { checkBrowserGates, checkDoctorUnavailableStates, checkGateInitialStates } from "./browser-gates";
import { advance } from "./browser-snapshot-fixture";
import { writeFixtureFile } from "./http-fixture";
import { fullMarkdown, markdownSecret, oversizedProjection, parserFailureText } from "./markdown-fixture";
import {
  encodeRecord,
  message,
  noMarkers,
  rolloutBody,
  row,
  taskWithSession,
  toolCall,
  toolOutput,
  turn,
} from "./session-fixture";

const build = browserBuild();
let components: string;

beforeAll(async () => {
  components = await build.prepare();
}, 30_000);
afterAll(() => {
  build.cleanup();
});

type Theme = "light" | "dark";
const exact = { exact: true };
const filesTitle = "规格与运行文件";
const taskApi = "/api/instances/alpha/tasks/" + primaryTask;
const secrets = [fileSecret, toolSecret, outputSecret, cipherSecret];

const button = (at: Locator | Page, name: string) => at.getByRole("button", { name, ...exact });
const title = (at: Locator | Page, name: string) => at.getByRole("heading", { name, ...exact });

async function shown(locator: Locator) {
  await locator.waitFor({ state: "visible" });
}

async function openPanel(page: Page, name: string) {
  await page.getByRole("tab", { name, ...exact }).click();
  const panel = page.getByRole("tabpanel", { name, ...exact });
  await shown(panel);
  expect(await page.getByRole("dialog").count()).toBe(0);
  return panel;
}

async function openFiles(page: Page) {
  const panel = await openPanel(page, "文件与事件");
  await button(panel, filesTitle).click();
  return panel.locator(".file-browser");
}

async function checkMarkdown(rendered: Locator) {
  for (let level = 1; level <= 6; level++) {
    await shown(rendered.getByRole("heading", { level, name: "Heading " + level, ...exact }));
  }
  expect(await rendered.locator("p").filter({ hasText: "A fixture paragraph" }).count()).toBe(1);
  for (const [selector, value] of [
    ["strong", "bold fixture"],
    ["em", "italic fixture"],
    ["del", "struck fixture"],
    ["ol li:first-child", "ordered fixture"],
    ["ul li", "unordered fixture"],
    ["blockquote", "quoted fixture"],
    ["p code", "inline fixture"],
    ["pre code", "const fencedFixture = true;"],
    ["thead th", "Fixture column"],
    ["tbody td", "Fixture cell"],
  ]) {
    await shown(rendered.locator(selector).getByText(value, exact));
  }
  expect(await rendered.locator("hr").count()).toBe(1);
  const boxes = rendered.getByRole("checkbox");
  expect(await boxes.count()).toBe(2);
  expect(await boxes.nth(0).isChecked()).toBe(true);
  expect(await boxes.nth(1).isChecked()).toBe(false);
  expect((await boxes.nth(0).isDisabled()) && (await boxes.nth(1).isDisabled())).toBe(true);
}

async function readable(locator: Locator) {
  expect(
    await locator.evaluate((element) => {
      const style = getComputedStyle(element);
      let ancestor: Element | null = element;
      while (ancestor && getComputedStyle(ancestor).backgroundColor === "rgba(0, 0, 0, 0)") {
        ancestor = ancestor.parentElement;
      }
      const luminance = (value: string) => {
        const channels =
          value
            .match(/[\d.]+/g)
            ?.slice(0, 3)
            .map(Number) ?? [];
        return channels.reduce((total, channel, index) => {
          const rgb = channel / 255;
          return (
            total +
            [0.2126, 0.7152, 0.0722][index] * (rgb <= 0.04045 ? rgb / 12.92 : ((rgb + 0.055) / 1.055) ** 2.4)
          );
        }, 0);
      };
      const fore = luminance(style.color);
      const back = luminance(ancestor ? getComputedStyle(ancestor).backgroundColor : "rgb(255, 255, 255)");
      const bounds = element.getBoundingClientRect();
      return (
        style.visibility === "visible" &&
        bounds.width > 0 &&
        bounds.height > 0 &&
        (Math.max(fore, back) + 0.05) / (Math.min(fore, back) + 0.05) >= 4.5
      );
    }),
  ).toBe(true);
}

async function inertMarkdown(page: Page, rendered: Locator) {
  const literal = await rendered.innerText();
  expect(literal).toContain("<script>window.__browserMarkdownRan = true</script>");
  expect(literal).toContain('<iframe src="' + embeddingMarker + '/html"></iframe>');
  expect(literal).toContain("Markdown image fixture");
  expect(await rendered.locator("script, iframe, img").count()).toBe(0);
  expect(await page.evaluate(() => Reflect.get(globalThis, "__browserMarkdownRan") === undefined)).toBe(true);
}

async function checkLinks(rendered: Locator) {
  for (const [label, href] of allowedLinks) {
    const link = rendered.getByRole("link", { name: label, ...exact });
    await shown(link);
    expect(await link.getAttribute("href")).toBe(href);
    expect(await link.getAttribute("target")).toBe("_blank");
    expect((await link.getAttribute("rel"))?.split(/\s+/).sort()).toEqual(["noopener", "noreferrer"]);
  }
  for (const markdownLink of blockedLinks) {
    const label = markdownLink.slice(1, markdownLink.indexOf("]"));
    await shown(rendered.getByText(label, { exact: false }));
    expect(await rendered.getByRole("link", { name: label, ...exact }).count()).toBe(0);
  }
  expect(await rendered.getByRole("link").count()).toBe(allowedLinks.length);
}

async function runBrowser(
  theme: Theme,
  cases: string,
  check: (scope: {
    fixture: ReturnType<typeof browserFixture>;
    page: Page;
    traffic: ReturnType<typeof observeBrowser>;
  }) => Promise<void>,
  options?: Partial<{
    viewport: { width: number; height: number };
    entry: string;
    localGit: boolean;
    seed: (fixture: ReturnType<typeof browserFixture>) => void;
    setup: (page: Page) => Promise<void>;
  }>,
) {
  const fixture = browserFixture(build.dist, { localGit: options?.localGit });
  let browser: Browser | undefined;
  let context: BrowserContext | undefined;
  let page: Page | undefined;
  try {
    // Share the build, but keep the Chrome process lifetime within each test.
    browser = await build.launch();
    context = await browser.newContext({
      viewport: options?.viewport ?? { width: 1280, height: 720 },
      colorScheme: theme,
    });
    if (theme === "dark")
      await context.addInitScript(() => {
        if (location.protocol === "http:" && localStorage.getItem("forge-ui-theme") === null)
          localStorage.setItem("forge-ui-theme", "dark");
      });
    options?.seed?.(fixture);
    await fixture.start();
    page = await context.newPage();
    page.setDefaultTimeout(5000);
    const traffic = observeBrowser(page);
    await options?.setup?.(page);
    await page.goto(fixture.origin + (options?.entry ?? taskHref("alpha")));
    if (!options) await shown(title(page, primaryTask));
    await page.waitForFunction((wanted) => document.documentElement.dataset.theme === wanted, theme);
    await check({ fixture, page, traffic });
    expect(traffic.errors).toEqual([]);
    expect([...traffic.methods]).toEqual(["GET"]);
    expect(traffic.paths.filter((url) => url.pathname.startsWith(embeddingMarker))).toHaveLength(0);
    const responseCounts: Record<string, number> = {};
    for (const { path, status } of traffic.responses) {
      const resource = path.split("/").at(-1);
      const key = (resource === primaryTask || resource === archiveTask ? "task" : resource) + "/" + status;
      responseCounts[key] = (responseCounts[key] ?? 0) + 1;
    }
    console.info(
      "Browser " +
        cases +
        " " +
        theme +
        " " +
        JSON.stringify({
          responses: responseCounts,
          pageErrors: traffic.errors.length,
          embedRequests: 0,
        }),
    );
  } finally {
    try {
      // Route handlers can still be reading fetched responses after the last UI assertion.
      await page?.unrouteAll({ behavior: "wait" });
    } finally {
      try {
        await context?.close();
      } finally {
        try {
          await browser?.close();
        } finally {
          await fixture.close();
        }
      }
    }
  }
}

test("T11 component contracts keep scoped targets, Markdown links, and module declarations", async () => {
  await runBrowser("light", "T11 components", async ({ fixture, page }) => {
    await page.route("**/browser-components", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="components"></div>',
      }),
    );
    await page.goto(fixture.origin + "/browser-components");
    const mailHref = "mailto:example@example.test";
    const placeholderHref = "mailto:example@localhost";
    const projected = projectMarkdown(markdown.replace(mailHref, placeholderHref));
    // Exercise the renderer with a dotted mail domain that server projection would redact.
    for (const paragraph of projected ?? []) {
      if (typeof paragraph !== "string" && paragraph[0] === "p") {
        for (const link of paragraph[1]) {
          if (typeof link !== "string" && link[0] === "a" && link[1] === placeholderHref) {
            link[1] = mailHref;
          }
        }
      }
    }
    await page.evaluate<void, { text: string; markdown: unknown }>(
      (preview) => {
        Object.assign(globalThis, { markdownComponentFixture: preview });
      },
      { text: markdown, markdown: projected },
    );
    await page.addScriptTag({ path: components });
    const values = await page.evaluate(() => Reflect.get(globalThis, "browserComponentContracts"));
    expect(values).toEqual({
      sorted: ["alpha", "zeta", "a.txt", "z.txt"],
      specAncestors: ["spec:", "spec:alpha", "spec:alpha/middle"],
      runAncestors: ["run:", "run:alpha", "run:alpha/middle"],
      registry: [
        {
          id: "session-tree",
          slot: "sessions",
          order: 10,
          defaultOpen: true,
          lazy: true,
          topics: ["session.activity", "ledger.milestone", "instance.health"],
        },
        ...["spec-run-viewer", "ledger-events"].map((id) => ({
          id,
          slot: "artifacts",
          order: 10,
          defaultOpen: true,
          lazy: true,
          topics: ["ledger.milestone", "instance.health"],
        })),
      ],
    });
    const docs = readFileSync(join(import.meta.dir, "../../ui/API.md"), "utf8");
    for (const anchor of [
      "GET /sessions",
      "GET /sessions/{sessionId}/transcript",
      "session.activity",
      "snapshot.required",
      "Last-Event-ID",
      "transcript_cursor_invalid",
      "transcript_unavailable",
      'kind: "artifact", scope, path?',
      'kind: "event", seq?',
      'kind: "session", sessionId',
      'kind: "diff", repo, path, mode, commit?',
      "modulesFor(slot, artifactView?)",
      "从原有插槽迁移",
    ])
      expect(docs).toContain(anchor);

    const tree = page.getByRole("navigation", { name: "任务文件" });
    await button(tree, "runs/").click();
    await button(page.getByRole("group", { name: "文件来源" }), "规格").click();
    expect(await button(tree, "runs/").count()).toBe(0);
    await button(page, "Reveal fixture target").click();
    await shown(page.getByText("Nested Alpha run fixture", exact));
    expect(await button(tree, "specs/").count()).toBe(0);
    for (const folder of ["runs/", "alpha", "middle"]) {
      expect(await button(tree, folder).getAttribute("aria-expanded")).toBe("true");
    }
    expect(await tree.locator('[title="alpha/middle/shared.txt"]').getAttribute("aria-pressed")).toBe("true");

    writeFixtureFile(
      join(fixture.alpha.path, ".workbench/runs", primaryTask, "alpha/middle/missing.txt"),
      "Wrong scope fixture",
    );
    await button(page, "Reveal missing fixture target").click();
    await shown(page.getByText("找不到文件 alpha/middle/missing.txt。请选择其他文件。", exact));
    expect(await page.getByText("Wrong scope fixture", exact).count()).toBe(0);
    expect(await page.getByText("Nested Alpha run fixture", exact).count()).toBe(0);
    const rendered = page.getByRole("region", { name: "Fixture markdown" }).locator(".markdown-view");
    await checkMarkdown(rendered);
    await checkLinks(rendered);
    await checkIconBaseline(page);
  });
}, 30_000);

/** Compare SVG attributes and ordered shapes captured from Lucide 1.91 at the 0.12.1 baseline. */
async function checkIconBaseline(page: Page) {
  expect(Object.keys(iconBaseline.references)).toHaveLength(17);
  expect(Object.keys(iconBaseline.svgHashes)).toHaveLength(30);
  const uiRoot = join(import.meta.dir, "../../ui/src");
  const sources = new Bun.Glob("**/*.{ts,tsx}").scanSync(uiRoot);
  for (const path of sources) {
    const source = readFileSync(join(uiRoot, path), "utf8");
    expect(source, path).not.toContain('from "lucide-preact"');
    expect(source, path).not.toContain("from 'lucide-preact'");
  }
  // Stage 2 moves the shell controls and task navigation. The frozen icon geometry is still tested
  // for every original icon below, wherever the current UI uses it.
  const entries = await page.evaluate(() => {
    Reflect.get(globalThis, "renderIconFixture")();
    function normalize(element: Element): unknown {
      return [
        element.tagName,
        Array.from(element.attributes, ({ name, value }) => [name, value]).sort(),
        Array.from(element.children, normalize),
      ];
    }
    return Array.from(
      document.querySelectorAll("[data-fixture-icon]"),
      (host) =>
        [
          host.getAttribute("data-fixture-icon")!,
          Array.from(host.querySelectorAll("svg"), (svg) => JSON.stringify(normalize(svg))),
        ] as const,
    );
  });
  for (const [name, svg] of entries) {
    expect(
      svg.map((value) => createHash("sha256").update(value).digest("hex")),
      name,
    ).toEqual(iconBaseline.svgHashes[name as keyof typeof iconBaseline.svgHashes]);
  }
  expect(entries).toHaveLength(30);
}

async function checkFileTree(dialog: Locator) {
  const tree = dialog.getByRole("navigation", { name: "任务文件" });
  const spec = button(tree, "specs/").locator("..");
  const run = button(tree, "runs/").locator("..");
  await shown(button(tree, "runs/"));
  expect(await tree.locator(":scope > ul > li > button").allTextContents()).toEqual(["specs/", "runs/"]);
  expect(await spec.locator(":scope > ul > li > button").allTextContents()).toEqual([
    "alpha",
    "zeta",
    "a.txt",
    "binary.bin",
    "guide.markdown",
    "guide.md",
    "large.txt",
    "missing.txt",
    "z.txt",
  ]);
  expect(await run.locator(":scope > ul > li > button").allTextContents()).toEqual([
    "alpha",
    "zeta",
    "a.txt",
    "memory.md",
  ]);
  const alpha = button(spec, "alpha");
  const closedIcons = await alpha
    .locator("svg")
    .evaluateAll((items) => items.map((item) => item.getAttribute("class")));
  expect(closedIcons.map((value) => value?.match(/lucide-(?:chevron-right|folder)\b/)?.[0])).toEqual([
    "lucide-chevron-right",
    "lucide-folder",
  ]);
  await alpha.click();
  expect(await alpha.getAttribute("aria-expanded")).toBe("true");
  const openIcons = await alpha
    .locator("svg")
    .evaluateAll((items) => items.map((item) => item.getAttribute("class")));
  expect(openIcons.map((value) => value?.match(/lucide-(?:chevron-down|folder-open)\b/)?.[0])).toEqual([
    "lucide-chevron-down",
    "lucide-folder-open",
  ]);
  const nested = alpha.locator("..").locator(":scope > ul");
  expect(await nested.evaluate((node) => parseFloat(getComputedStyle(node).borderLeftWidth))).toBeGreaterThan(
    0,
  );
  expect(await nested.locator(":scope > li > button").allTextContents()).toEqual([
    "middle",
    "zeta",
    "a.txt",
    "b.txt",
  ]);
  await button(nested, "middle").click();
  const sameSpec = spec.locator('[title="alpha/middle/shared.txt"]');
  await requestAfter(
    sameSpec.page(),
    taskApi + "/artifact",
    () => sameSpec.click(),
    (q) => q.get("scope") === "spec" && q.get("path") === "alpha/middle/shared.txt",
  );
  await shown(dialog.getByText("Nested Alpha spec fixture", exact));
  expect(await sameSpec.getAttribute("aria-pressed")).toBe("true");
  expect(await sameSpec.locator("svg.lucide-file").count()).toBe(1);
  await alpha.click();
  expect(await alpha.getAttribute("aria-expanded")).toBe("false");
  expect(await sameSpec.count()).toBe(0);

  const filters = dialog.getByRole("group", { name: "文件来源" });
  await button(filters, "运行记录").click();
  expect(await spec.count()).toBe(0);
  const memory = button(run, "memory.md");
  const memoryRequest = await requestAfter(
    memory.page(),
    taskApi + "/artifact",
    () => memory.click(),
    (q) => q.get("scope") === "run" && q.get("path") === "memory.md",
  );
  await expectStatus(memoryRequest.response(), 200);
  await shown(title(dialog, `Task ${primaryTask} · OPEN`));
  await button(run, "alpha").click();
  await button(run, "middle").click();
  const sameRun = run.locator('[title="alpha/middle/shared.txt"]');
  await requestAfter(
    sameRun.page(),
    taskApi + "/artifact",
    () => sameRun.click(),
    (q) => q.get("scope") === "run" && q.get("path") === "alpha/middle/shared.txt",
  );
  await shown(dialog.getByText("Nested Alpha run fixture", exact));
  expect(await sameRun.getAttribute("aria-pressed")).toBe("true");
  await button(filters, "规格").click();
  expect(await run.count()).toBe(0);
  expect(await button(spec, "alpha").getAttribute("aria-expanded")).toBe("false");
  await button(filters, "全部").click();
  await shown(button(tree, "runs/"));
  await shown(button(tree, "specs/"));
  return spec;
}

async function expectStatus(response: Promise<Response | null>, status: number) {
  expect((await response)?.status()).toBe(status);
}

async function checkFileReads(page: Page, dialog: Locator, spec: Locator, removed: string) {
  const scope = dialog.getByRole("group", { name: "文件来源" });
  await button(scope, "规格").click();
  unlinkSync(removed);
  const select = (name: string) => button(spec.locator(":scope > ul"), name).click();
  const missing = await requestAfter(
    page,
    taskApi + "/artifact",
    () => select("missing.txt"),
    (q) => q.get("path") === "missing.txt",
  );
  await expectStatus(missing.response(), 404);
  const error = dialog.getByRole("alert");
  await shown(error);
  expect(await error.innerText()).toMatch(/artifact was not found/i);
  writeFixtureFile(removed, "Restored file fixture");
  expect(await button(error, "重试").count()).toBe(0);
  await select("a.txt");
  await shown(dialog.getByText("Plain file fixture", exact));
  await requestAfter(
    page,
    taskApi + "/artifact",
    () => select("missing.txt"),
    (q) => q.get("scope") === "spec" && q.get("path") === "missing.txt",
  );
  await shown(dialog.getByText("Restored file fixture", exact));

  const binary = await requestAfter(
    page,
    taskApi + "/artifact",
    () => select("binary.bin"),
    (q) => q.get("path") === "binary.bin",
  );
  await expectStatus(binary.response(), 400);
  await shown(error);
  expect(await error.innerText()).toMatch(/safe UTF-8 text/);

  const large = await requestAfter(
    page,
    taskApi + "/artifact",
    () => select("large.txt"),
    (q) => q.get("path") === "large.txt",
  );
  const response = (await large.response())!;
  expect(response.status()).toBe(200);
  const preview = (await response.json()) as { text: string; truncated: boolean };
  expect(preview.truncated).toBe(true);
  expect(Buffer.byteLength(preview.text)).toBeLessThanOrEqual(256 * 1024);
  await shown(dialog.getByText("预览已截断，完整内容请查看本地源文件。", exact));
  const displayed = await dialog.locator("pre").textContent();
  expect(displayed?.startsWith("Large file fixture\n")).toBe(true);
  noMarkers(displayed ?? "", ["BEYOND_PREVIEW_FIXTURE"]);
  await select("a.txt");
  await shown(dialog.getByText("Plain file fixture", exact));
  expect(await dialog.getByRole("group", { name: "Markdown 预览模式" }).count()).toBe(0);

  for (const file of ["guide.md", "guide.markdown"]) {
    const request = await requestAfter(
      page,
      taskApi + "/artifact",
      () => select(file),
      (q) => q.get("path") === file,
    );
    const artifact = (await (await request.response())!.json()) as { text: string };
    noMarkers(artifact.text, [fileSecret]);
    const rendered = dialog.locator(".markdown-view");
    await checkMarkdown(rendered);
    await inertMarkdown(page, rendered);
    expect(await button(dialog, "渲染视图").getAttribute("aria-pressed")).toBe("true");
    for (const selector of ["p", "pre", "table", "a"]) await readable(rendered.locator(selector).first());
    await button(dialog, "原文").click();
    const source = dialog.locator(".file-preview pre");
    await shown(source);
    expect((await source.textContent()) === artifact.text).toBe(true);
    await readable(source);
    await button(dialog, "渲染视图").click();
    await checkMarkdown(rendered);
  }
}

async function bounds(page: Page) {
  return page.evaluate(() => {
    const scroller = document.scrollingElement!;
    const header = document.querySelector(".pipeline-header")!;
    const masthead = document.querySelector(".masthead")!;
    const body = document.querySelector("[role=tabpanel]:not([hidden])")!;
    return {
      scroller: scroller.tagName,
      scroll: scroller.scrollTop,
      viewportTop: 0,
      viewportHeight: document.documentElement.clientHeight,
      extent: scroller.scrollHeight - document.documentElement.clientHeight,
      headerTop: header.getBoundingClientRect().top,
      headerBottom: header.getBoundingClientRect().bottom,
      headerPosition: getComputedStyle(header).position,
      mastheadTop: masthead.getBoundingClientRect().top,
      mastheadPosition: getComputedStyle(masthead).position,
      bodyTop: body.getBoundingClientRect().top,
      bodyPosition: getComputedStyle(body).position,
    };
  });
}

async function checkScroll(page: Page) {
  await page.evaluate(() => scrollTo(0, 0));
  const initial = await bounds(page);
  expect(initial.headerTop).toBeGreaterThanOrEqual(initial.viewportTop);
  expect(initial.headerBottom).toBeLessThan(initial.viewportHeight);
  expect(initial.extent).toBeGreaterThan(initial.headerBottom + 10);
  expect(initial.headerPosition).not.toBe("sticky");
  expect(initial.scroller).toBe("HTML");
  expect(initial.mastheadPosition).toBe("static");
  expect(initial.bodyPosition).toBe("static");
  for (const target of [initial.headerTop / 2, initial.headerBottom + 10]) {
    await page.evaluate((y) => scrollTo(0, y), target);
    const moved = await bounds(page);
    expect(moved.scroll).toBeGreaterThan(initial.scroll);
    expect(moved.headerTop - initial.headerTop).toBeCloseTo(-moved.scroll, 0);
    expect(moved.mastheadPosition).toBe(initial.mastheadPosition);
    expect(moved.bodyPosition).toBe(initial.bodyPosition);
    expect(moved.mastheadTop - initial.mastheadTop).toBeCloseTo(-moved.scroll, 0);
    expect(moved.bodyTop - initial.bodyTop).toBeCloseTo(-moved.scroll, 0);
  }
  const offscreen = await bounds(page);
  expect(offscreen.headerBottom).toBeLessThan(initial.viewportTop);
  await page
    .getByRole("region", { name: "Spec & Freeze" })
    .getByRole("button", { name: /规格文件/ })
    .click();
  const files = page.getByRole("tabpanel", { name: "文件与事件", ...exact });
  await shown(files.getByRole("navigation", { name: "任务文件" }));
  await openPanel(page, "门禁与进展");
  await page
    .getByRole("navigation", { name: "详细证据" })
    .getByRole("button", { name: /账本事件/ })
    .click();
  const events = files.locator(".event-browser");
  await shown(events.getByText("TASK_OPENED", exact));
  expect(await events.evaluate((node) => getComputedStyle(node).position)).not.toBe("fixed");
  await shown(button(events, "验证链完整性"));
  await openPanel(page, "门禁与进展");
  await page.evaluate(() => scrollTo(0, 0));
  const returned = await bounds(page);
  expect(returned.headerTop).toBeCloseTo(initial.headerTop, 0);
  expect(returned.headerBottom).toBeCloseTo(initial.headerBottom, 0);
  console.info(
    "Browser B04 heading " +
      JSON.stringify({
        scroller: initial.scroller,
        viewportHeight: initial.viewportHeight,
        initialBottom: initial.headerBottom,
        scroll: offscreen.scroll,
        scrolledBottom: offscreen.headerBottom,
        returnedBottom: returned.headerBottom,
      }),
  );
}

for (const theme of ["light", "dark"] as const) {
  test("T07/T10/T11 built file preview, inline navigation and natural scrolling · " + theme, async () => {
    await runBrowser(theme, "T07/T10/T11", async ({ fixture, page, traffic }) => {
      const files = await openFiles(page);
      await shown(files.getByText("选择一个文件查看内容。", exact));
      expect(traffic.paths.some((url) => url.pathname === taskApi + "/artifact")).toBe(false);
      const spec = await checkFileTree(files);
      await checkFileReads(page, files, spec, fixture.removed);
      await openPanel(page, "门禁与进展");
      await checkScroll(page);
    });
  }, 45_000);
}

function card(page: Page, id: string) {
  return page.locator(".session-card").filter({ has: page.getByText(id, exact) });
}

async function checkSessionTree(page: Page, traffic: ReturnType<typeof observeBrowser>) {
  await shown(title(page, "会话树"));
  const main = card(page, mainSession);
  const child = card(page, childSession);
  await shown(main);
  await shown(child);
  await shown(card(page, unknownSession));
  expect(traffic.transcripts()).toHaveLength(0);
  const children = main.locator("..").locator(":scope > ul");
  await shown(children.getByText(childSession, exact));
  expect(
    await children.evaluate((node) => parseFloat(getComputedStyle(node).borderLeftWidth)),
  ).toBeGreaterThan(0);
  expect(
    await child
      .locator("..")
      .evaluate((node) => parseFloat(getComputedStyle(node, "::before").borderTopWidth)),
  ).toBeGreaterThan(0);
  expect(await main.innerText()).toMatch(/main[\s\S]+已完成[\s\S]+Token 100[\s\S]+25%/);
  expect(await child.innerText()).toMatch(
    /implementer[\s\S]+已中止[\s\S]+browser-model · high[\s\S]+轮次 2[\s\S]+工具 2[\s\S]+时长 15\.0 秒[\s\S]+Token 300[\s\S]+75%/,
  );
  expect(await main.getByRole("progressbar").getAttribute("value")).toBe("0.25");
  expect(await child.getByRole("progressbar").getAttribute("value")).toBe("0.75");
  await shown(page.getByText("部分 Token 统计未知，占比按已知用量计算。", exact));
  expect(await card(page, unknownSession).getByRole("progressbar").count()).toBe(0);
}

test("R10 built session tree shows deep review roles and exact self and subtree charges", async () => {
  const task = "review-browser-tree";
  const model = "fixture-review-browser";
  await runBrowser(
    "light",
    "R10",
    async ({ page }) => {
      await openPanel(page, "会话");
      const root = card(page, "browser-review-root");
      const controller = card(page, "browser-review-controller");
      const worker = card(page, "browser-review-worker");
      const leaf = card(page, "browser-review-history");
      await shown(root);
      await shown(controller);
      await shown(worker);
      await shown(leaf);
      expect(await root.innerText()).toMatch(
        /Token 13[\s\S]+费用 US\$21\.00[\s\S]+子树合计 130 Token · US\$210\.00/,
      );
      expect(await controller.innerText()).toMatch(
        /review-controller[\s\S]+费用 US\$42\.00[\s\S]+子树合计 117 Token · US\$189\.00/,
      );
      expect(await worker.innerText()).toMatch(
        /reviewer-quality[\s\S]+费用 US\$63\.00[\s\S]+子树合计 91 Token · US\$147\.00/,
      );
      expect(await leaf.innerText()).toMatch(/implementer[\s\S]+费用 US\$84\.00/);
      expect(await leaf.innerText()).not.toContain("子树合计");
      await shown(root.locator("..").locator(":scope > ul").getByText("browser-review-controller", exact));
      await shown(controller.locator("..").locator(":scope > ul").getByText("browser-review-worker", exact));
      await shown(worker.locator("..").locator(":scope > ul").getByText("browser-review-history", exact));
    },
    {
      entry: taskHref("alpha", task),
      seed({ alpha, sessions }) {
        taskWithSession(alpha.ledger!, task, { session: "browser-review-root" });
        const pricing = join(alpha.path, ".workbench/models.toml");
        appendFileSync(
          pricing,
          `\n[pricing."${model}"]\ninput_per_1m = 1000000\ncached_input_per_1m = 2000000\noutput_per_1m = 3000000\n`,
        );
        for (const [id, parent, role, weight] of [
          ["browser-review-root", undefined, undefined, 1],
          ["browser-review-controller", "browser-review-root", "review-controller", 2],
          ["browser-review-worker", "browser-review-controller", "reviewer-quality", 3],
          ["browser-review-history", "browser-review-worker", "implementer", 4],
        ] as const) {
          writeFixtureFile(
            join(sessions, "rollout-" + id + ".jsonl"),
            rolloutBody(
              id,
              [
                turn(1, id, "task_started"),
                row(1, "turn_context", { turn_id: id, model, effort: "low" }),
                tokenCount(2, tokens(10 * weight, 2 * weight, 0, 3 * weight, 0)),
                turn(4, id, "task_complete"),
              ],
              { parent, role },
            ),
          );
        }
      },
    },
  );
}, 30_000);

const firstPage = (query: URLSearchParams) => !query.has("cursor");
const nextPage = (query: URLSearchParams) => Boolean(query.get("cursor"));
const noQuery = (query: URLSearchParams) => !query.has("q");

function searchTranscript(dialog: Locator, text: string) {
  return async () => {
    await dialog.getByRole("searchbox", { name: "搜索转录" }).fill(text);
    await button(dialog, "搜索").click();
  };
}

async function checkStructured(page: Page, dialog: Locator) {
  const transcript = sessionUrl(childSession);
  expect(await card(page, childSession).getAttribute("aria-pressed")).toBe("true");
  for (const id of [mainSession, unknownSession]) {
    expect(await card(page, id).getAttribute("aria-pressed")).toBe("false");
  }
  const tree = (await page.locator(".session-sidebar").boundingBox())!;
  const detail = (await page.locator(".session-detail").boundingBox())!;
  const narrow = page.viewportSize()!.width === 375;
  expect(narrow ? detail.y >= tree.y + tree.height : detail.x >= tree.x + tree.width).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(page.viewportSize()!.width);

  const structured = dialog.getByLabel("结构化转录");
  await shown(structured.getByText("Child question fixture", exact));
  const assistant = structured.locator('article[data-record-kind="agent_message"] .markdown-view').first();
  await checkMarkdown(assistant);
  await inertMarkdown(page, assistant);
  for (const selector of ["p", "pre", "table", "a"]) await readable(assistant.locator(selector).first());
  expect(await structured.locator(".transcript-turn").allTextContents()).toEqual([
    "轮次未知",
    "第 1 轮",
    "第 2 轮",
  ]);
  await shown(structured.getByText("Second turn question", exact));
  await shown(structured.getByText("Second turn answer", exact));
  expect(await structured.getByText("加密内容已隐藏。", exact).count()).toBe(0);
  await shown(dialog.getByText("当前会话有 1 条加密记录，已隐藏密文。", exact));
  const failedTool = structured.locator(".transcript-tool").filter({ hasText: "build-fixture" });
  const summary = failedTool.locator("summary");
  await shown(summary.getByText("shell", exact));
  await shown(summary.getByText("失败", exact));
  await shown(summary.getByText("已截断", exact));
  expect(await failedTool.getAttribute("open")).toBeNull();
  await summary.click();
  await shown(failedTool.getByRole("heading", { name: "参数", exact: true }));
  await shown(failedTool.getByRole("heading", { name: "输出", exact: true }));
  expect(JSON.parse(await failedTool.locator("pre").nth(0).innerText()).API_TOKEN === "***").toBe(true);
  expect((await failedTool.locator("pre").nth(1).innerText()).includes("Failed output fixture")).toBe(true);
  noMarkers(await failedTool.innerText(), secrets);

  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  await shown(dialog.getByText("第 2 页", exact));
  await requestAfter(page, transcript, () => button(dialog, "上一页").click(), firstPage);
  await shown(structured.getByText("Child question fixture", exact));
  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  const filters = dialog.getByRole("group", { name: "结构化转录筛选" });
  for (const [label, kind] of [
    ["对话", "messages"],
    ["工具", "tools"],
    ["异常", "errors"],
    ["全部", null],
  ] as const) {
    await requestAfter(
      page,
      transcript,
      () => button(filters, label).click(),
      (q) => firstPage(q) && q.get("kind") === kind,
    );
    await shown(dialog.getByText("第 1 页", exact));
    if (kind === "messages") {
      await shown(structured.getByText("Child question fixture", exact));
      expect(await structured.locator(".transcript-tool").count()).toBe(0);
    }
    if (kind === "tools" || kind === "errors") {
      await shown(structured.locator(".transcript-tool").first());
      expect(await structured.getByText("Child question fixture", exact).count()).toBe(0);
      expect(await structured.locator(".transcript-tool").count()).toBe(kind === "tools" ? 2 : 1);
      if (kind === "errors")
        await shown(structured.locator('[data-record-kind="lifecycle"]').getByText("turn_aborted", exact));
    }
  }
  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  await requestAfter(
    page,
    transcript,
    () => button(dialog, "Raw JSONL").click(),
    (q) => q.get("view") === "raw" && firstPage(q),
  );
}

async function checkRaw(page: Page, dialog: Locator, childPath: string) {
  const transcript = sessionUrl(childSession);
  const raw = dialog.getByLabel("Raw JSONL 转录");
  await shown(raw.locator("summary").first());
  expect(await raw.evaluate((node) => getComputedStyle(node).fontFamily)).toContain("monospace");
  const config = raw.locator("details").first();
  await config.locator("summary").click();
  expect(await config.locator("pre").innerText()).toContain(childSession);
  const args = raw.locator("details").filter({ hasText: "build-fixture" });
  await args.locator("summary").click();
  expect((await args.locator("pre").innerText()).includes("***")).toBe(true);
  noMarkers((await raw.textContent()) ?? "", secrets);

  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  await requestAfter(
    page,
    transcript,
    searchTranscript(dialog, "nEeDlE hIt"),
    (q) => q.get("q") === "nEeDlE hIt" && firstPage(q),
  );
  await shown(raw.locator("summary").filter({ hasText: "Needle hit 00" }));
  expect(await raw.locator("details").count()).toBe(30);
  expect(await raw.getByText(/Nonmatching separator/).count()).toBe(0);
  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  await shown(raw.locator("summary").filter({ hasText: "Needle hit 31" }));
  expect(await raw.locator("details").count()).toBe(2);
  expect(await button(dialog, "下一页").isDisabled()).toBe(true);
  await shown(dialog.getByText("没有下一页。", exact));
  await requestAfter(page, transcript, () => button(dialog, "上一页").click(), firstPage);
  await shown(raw.locator("summary").filter({ hasText: "Needle hit 00" }));
  await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  const initialSearchPage = (q: URLSearchParams) =>
    firstPage(q) && q.get("view") === "raw" && q.get("q") === "nEeDlE hIt";
  await requestAfter(page, sessionUrl(mainSession), () => card(page, mainSession).click(), initialSearchPage);
  await shown(dialog.getByText("没有匹配的记录。", exact));
  await requestAfter(page, transcript, () => card(page, childSession).click(), initialSearchPage);
  await shown(raw.locator("summary").filter({ hasText: "Needle hit 00" }));
  const first = await requestAfter(
    page,
    transcript,
    searchTranscript(dialog, ""),
    (q) => noQuery(q) && firstPage(q),
  );
  const firstResponse = await first.response();
  expect(firstResponse?.status()).toBe(200);
  await firstResponse?.finished();
  await shown(raw.locator("summary").filter({ hasText: /session_meta/ }));
  await shown(dialog.getByText("第 1 页", exact));

  const replaced = childPath + ".next";
  writeFixtureFile(
    replaced,
    rolloutBody(childSession, childRecords, { parent: mainSession, role: "implementer" }),
  );
  renameSync(replaced, childPath);
  const stale = await requestAfter(page, transcript, () => button(dialog, "下一页").click(), nextPage);
  await expectStatus(stale.response(), 400);
  await shown(dialog.getByText("转录分页已失效，请从首页重新加载。", exact));
  await requestAfter(page, transcript, () => button(dialog, "从首页重新加载").click(), firstPage);
  await shown(raw.locator("summary").filter({ hasText: /session_meta/ }));
  await shown(dialog.getByText("第 1 页", exact));
}

/** Dispatch the SPA's usual back/forward event so delayed callbacks stay in the same JS document. */
async function navigate(page: Page, path: string) {
  await page.evaluate((href) => {
    history.pushState(null, "", href);
    dispatchEvent(new PopStateEvent("popstate"));
  }, path);
  await shown(page.locator('.connection[data-connection="connected"]'));
}

async function openSession(page: Page, id: string, instance = "alpha", task = primaryTask) {
  const request = await requestAfter(
    page,
    sessionUrl(id, instance, task),
    () => card(page, id).click(),
    firstPage,
  );
  await expectStatus(request.response(), task === archiveTask ? 404 : 200);
  return page.locator(".session-inspector");
}

async function checkLateResponses(page: Page) {
  await page.evaluate(() => {
    const nativeFetch = globalThis.fetch.bind(globalThis);
    const samples: Array<{ source: string; stale: boolean }> = [];
    let observer: MutationObserver | undefined;
    let frame: number;
    const sample = (source: string) => {
      const text = document.querySelector(".session-inspector")?.textContent ?? "";
      samples.push({ source, stale: text.includes("Child question fixture") });
    };
    const onFrame = () => {
      sample("frame");
      frame = requestAnimationFrame(onFrame);
    };
    const gates = new Map<
      string,
      { arrived: boolean; released: boolean; pending: number; release: () => void }
    >();
    Object.assign(globalThis, {
      browserWatchSelection() {
        samples.length = 0;
        observer = new MutationObserver(() => sample("mutation"));
        observer.observe(document.body, { childList: true, subtree: true, characterData: true });
        frame = requestAnimationFrame(onFrame);
      },
      browserWatchResult() {
        observer?.disconnect();
        cancelAnimationFrame(frame);
        return samples;
      },
      browserDelay(path: string) {
        const { promise, resolve } = Promise.withResolvers<void>();
        const gate = { arrived: false, released: false, pending: 0, release: resolve };
        gates.set(path, gate);
        const delayedFetch: typeof globalThis.fetch = Object.assign(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            if (typeof input !== "string" || new URL(input, location.href).pathname !== path)
              return nativeFetch(input, init);
            // Include additional refresh requests for the selected child until the gate opens.
            gate.pending++;
            try {
              const response = await nativeFetch(input, { ...init, signal: undefined });
              gate.arrived ||= response.ok;
              await promise;
              gate.released = true;
              return response;
            } finally {
              gate.pending--;
            }
          },
          { preconnect: nativeFetch.preconnect },
        );
        globalThis.fetch = delayedFetch;
      },
      browserDelayed(path: string, stage: "arrived" | "released") {
        const gate = gates.get(path);
        return stage === "released" ? gate?.released && gate.pending === 0 : gate?.arrived;
      },
      browserRelease(path: string) {
        globalThis.fetch = nativeFetch;
        gates.get(path)?.release();
      },
    });
  });
  const delay = (path: string) => page.evaluate((url) => Reflect.get(globalThis, "browserDelay")(url), path);
  const wait = (path: string, state: string) =>
    page.waitForFunction(
      ([url, stage]) => Reflect.get(globalThis, "browserDelayed")(url, stage),
      [path, state],
    );
  const release = async (path: string) => {
    await page.evaluate((url) => Reflect.get(globalThis, "browserRelease")(url), path);
    await wait(path, "released");
    await page.evaluate(
      () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
    );
  };

  async function assertCleanFrames() {
    const samples = (await page.evaluate(() => Reflect.get(globalThis, "browserWatchResult")())) as {
      source: string;
      stale: boolean;
    }[];
    expect(samples.some(({ source }) => source === "frame")).toBe(true);
    expect(samples.filter(({ stale }) => stale)).toEqual([]);
  }
  const watch = () => page.evaluate(() => Reflect.get(globalThis, "browserWatchSelection")());
  const childPath = sessionUrl(childSession);
  await watch();
  await delay(childPath);
  await card(page, childSession).click();
  await wait(childPath, "arrived");
  const inspector = page.locator(".session-inspector");
  const mainRequest = await requestAfter(
    page,
    sessionUrl(mainSession),
    () => card(page, mainSession).click(),
    firstPage,
  );
  await expectStatus(mainRequest.response(), 200);
  await shown(inspector.getByText("Main transcript fixture", exact));
  await release(childPath);
  expect(await card(page, mainSession).getAttribute("aria-pressed")).toBe("true");
  await shown(inspector.getByText("Main transcript fixture", exact));
  expect(await inspector.getByText("Child question fixture", exact).count()).toBe(0);
  await assertCleanFrames();

  await watch();
  await delay(childPath);
  await card(page, childSession).click();
  await wait(childPath, "arrived");
  await navigate(page, taskHref("bravo") + "?tab=sessions");
  const switched = await openSession(page, "bravo-main", "bravo");
  await shown(switched.getByText("Bravo transcript fixture", exact));
  await release(childPath);
  expect(await card(page, "bravo-main").getAttribute("aria-pressed")).toBe("true");
  expect(await switched.getByText("Child question fixture", exact).count()).toBe(0);
  await assertCleanFrames();
  expect(await card(page, "bravo-main").getByRole("progressbar").count()).toBe(0);
  await navigate(page, taskHref("alpha", archiveTask) + "?tab=sessions");
  const historic = card(page, missingSession);
  await shown(historic);
  expect(await historic.innerText()).toMatch(/已归档[\s\S]+historic-model · low[\s\S]+工具 3[\s\S]+Token 0/);
  expect(await historic.getByRole("progressbar").count()).toBe(0);
  const archive = await openSession(page, missingSession, "alpha", archiveTask);
  const unavailable = archive.getByRole("alert");
  await shown(unavailable);
  expect(await unavailable.innerText()).toMatch(/unavailable|不可用/i);
  await navigate(page, taskHref("alpha") + "?tab=sessions");
}

async function checkReconnect(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  traffic: ReturnType<typeof observeBrowser>,
) {
  const inspector = await openSession(page, childSession);
  await shown(inspector.getByText("Child question fixture", exact));
  const cdp = await page.context().newCDPSession(page);
  const activityTasks: string[] = [];
  await cdp.send("Network.enable");
  cdp.on("Network.eventSourceMessageReceived", ({ eventName, data }) => {
    if (eventName !== "session.activity") return;
    const { task_id } = JSON.parse(data) as { task_id: string };
    activityTasks.push(task_id);
  });
  const marker = "Live transcript update fixture";
  await requestAfter(
    page,
    sessionUrl(childSession),
    searchTranscript(inspector, marker),
    (q) => q.get("q") === marker,
  );
  await shown(inspector.getByText("没有匹配的记录。", exact));
  const requests = traffic.transcripts().length;
  appendFileSync(fixture.outside, encodeRecord(turn(90, "outside-turn", "task_started")));
  appendFileSync(
    fixture.child,
    [message(90, "assistant", marker), toolCall(91, "third"), toolOutput(92, "third", "SSE update fixture")]
      .map(encodeRecord)
      .join(""),
  );
  await shown(card(page, childSession).getByText("3", exact));
  await shown(inspector.getByText("Live transcript update fixture", exact));
  expect(activityTasks).toContain(primaryTask);
  expect(activityTasks.every((task) => task === primaryTask)).toBe(true);
  expect(await card(page, childSession).getAttribute("aria-pressed")).toBe("true");
  expect(traffic.transcripts().length).toBeGreaterThan(requests);
  await openPanel(page, "门禁与进展");
  let hiddenRequests = traffic.transcripts().length;
  const hiddenStart = traffic.paths.length;
  appendFileSync(
    fixture.child,
    [
      turn(93, "hidden-turn", "task_started"),
      toolCall(94, "hidden-call"),
      toolOutput(95, "hidden-call", "Hidden fixture"),
    ]
      .map(encodeRecord)
      .join(""),
  );
  // Establish a visible workflow refresh window without a hidden sessions subscription.
  await requestAfter(page, taskApi + "/workflow", async () => {
    advance(fixture, fixture.alpha.path, primaryTask, primaryTask);
  });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  expect(traffic.transcripts()).toHaveLength(hiddenRequests);
  expect(traffic.paths.slice(hiddenStart).some((url) => url.pathname === taskApi + "/sessions")).toBe(false);
  await openPanel(page, "会话");
  await shown(card(page, childSession).getByText("4", exact));
  await openPanel(page, "门禁与进展");
  hiddenRequests = traffic.transcripts().length;

  const recovery: string[] = [];
  cdp.on("Network.eventSourceMessageReceived", ({ eventName, data }) => {
    if (eventName === "snapshot.required") recovery.push((JSON.parse(data) as { reason: string }).reason);
  });
  try {
    await fixture.stop();
    await shown(page.locator('.connection[data-connection="reconnecting"]'));
    writeFixtureFile(
      fixture.child,
      rolloutBody(
        childSession,
        [
          ...childRecords,
          ...[90, 92].flatMap((at) => [
            toolCall(at, String(at)),
            toolOutput(at + 1, String(at), "Recovered fixture"),
          ]),
        ],
        { parent: mainSession, role: "implementer" },
      ),
    );
    const before = traffic.paths.length;
    const recalibrated = page.waitForResponse(
      (response) => new URL(response.url()).pathname === taskApi + "/workflow",
    );
    await fixture.start();
    await shown(page.locator('.connection[data-connection="connected"]'));
    await recalibrated;
    expect(recovery).toContain("cursor_unavailable");
    const refreshed = traffic.paths.slice(before).map(({ pathname }) => pathname);
    expect(refreshed).toContain(taskApi + "/workflow");
    expect(refreshed).not.toContain(taskApi + "/sessions");
    expect(refreshed.some((path) => path.includes("/bravo/") || path.includes("/other-task"))).toBe(false);
    expect(traffic.transcripts()).toHaveLength(hiddenRequests);
    expect(await page.getByRole("dialog").count()).toBe(0);
    await openPanel(page, "会话");
    await shown(card(page, childSession).getByText("4", exact));
    const reopened = await openSession(page, childSession);
    await shown(reopened.getByText("Child question fixture", exact));
    console.info("Browser T05 recovery cursor_unavailable, tools 2 → 3 → 4, hidden transcript requests 0");
  } finally {
    await cdp.detach();
  }
}

for (const theme of ["light", "dark"] as const) {
  test("T05 built session tree, transcript accordions, cursors, stale results and SSE recovery · " +
    theme, async () => {
    await runBrowser(
      theme,
      "T05",
      async ({ fixture, page, traffic }) => {
        await openPanel(page, "会话");
        await checkSessionTree(page, traffic);
        const inspector = await openSession(page, childSession);
        await checkStructured(page, inspector);
        await checkRaw(page, inspector, fixture.child);
        await openPanel(page, "门禁与进展");
        await openPanel(page, "会话");
        await checkLateResponses(page);
        await checkReconnect(page, fixture, traffic);
      },
      { viewport: theme === "dark" ? { width: 375, height: 812 } : { width: 1280, height: 720 } },
    );
  }, 60_000);
}

for (const theme of ["light", "dark"] as const) {
  for (const [cases, viewport, narrow] of [
    ["T01/T02", { width: 1280, height: 720 }, false],
    ["T01/T02", { width: 375, height: 812 }, true],
  ] as const) {
    test(`${cases} built gates and binding layout · ${theme} · ${viewport.width}×${viewport.height}`, async () => {
      await runBrowser(theme, cases, ({ page }) => checkBrowserGates(page, theme, narrow), {
        viewport,
        entry: "/w/alpha",
        localGit: true,
        seed: ({ alpha }) => seedBrowserGates(alpha),
      });
    }, 30_000);
  }
}

test("T03 built routing, keyboard activation and browser history", async () => {
  await runBrowser("light", "T03", ({ page, fixture, traffic }) =>
    checkTabHistory(page, fixture.origin, traffic),
  );
}, 45_000);

test("T04 built default workflow and foreground-only task requests", async () => {
  let stream: Awaited<ReturnType<typeof holdTabStream>> | undefined;
  try {
    await runBrowser(
      "light",
      "T04",
      ({ page, fixture, traffic }) => checkTabRequestBoundaries(page, fixture, traffic, stream!),
      {
        setup: async (page) => {
          stream = await holdTabStream(page);
        },
      },
    );
  } finally {
    stream?.dispose();
  }
}, 30_000);

test("T08 first session subscription converges across a completion before observer readiness", async () => {
  await runBrowser(
    "light",
    "T08 initial task stream",
    async ({ page, fixture, traffic }) => {
      await shown(title(page, "Spec & Freeze"));
      await shown(page.locator('.connection[data-connection="connected"]'));
      const sessionsPath = taskApi + "/sessions";
      const release = Promise.withResolvers<void>();
      const isTaskStream = (url: URL) =>
        url.pathname === "/api/events" &&
        url.searchParams.get("instance") === "alpha" &&
        url.searchParams.get("task") === primaryTask;
      await page.route(
        isTaskStream,
        async (route) => {
          await release.promise;
          await route.continue();
        },
        { times: 1 },
      );
      const child = card(page, childSession);
      const readStatus = async () => {
        const response = await page.request.get(fixture.origin + sessionsPath);
        expect(response.status()).toBe(200);
        const list = (await response.json()) as SessionList;
        return list.sessions.find((session) => session.session_id === childSession)?.status;
      };
      try {
        await requestAfter(
          page,
          "/api/events",
          () => page.getByRole("tab", { name: "会话", ...exact }).click(),
          (params) => params.get("instance") === "alpha" && params.get("task") === primaryTask,
        );
        expect(await readStatus()).toBe("running");
        // A client that reads before subscribing must have received its stale tree before the only write.
        if (traffic.paths.some((url) => url.pathname === sessionsPath)) {
          await shown(child.getByText("进行中", exact));
        }
        appendFileSync(fixture.child, encodeRecord(turn(91, "first-subscription", "task_complete")));
        expect(await readStatus()).toBe("completed");
        release.resolve();
        await shown(child.getByText("已完成", exact));
        expect(await child.getByText("进行中", exact).count()).toBe(0);
        expect(traffic.transcripts()).toHaveLength(0);
      } finally {
        release.resolve();
      }
    },
    {
      seed: (fixture) =>
        appendFileSync(fixture.child, encodeRecord(turn(90, "first-subscription", "task_started"))),
    },
  );
}, 30_000);

test("T07 built specification targets prioritize exact scope and default documents", async () => {
  await runBrowser(
    "light",
    "T07 files",
    ({ page, fixture, traffic }) => checkSpecTargets(page, fixture, traffic),
    {
      seed: seedArtifactTargets,
    },
  );
}, 30_000);

test("T07 built event filters, deep targets, missing event and read-only chain verification", async () => {
  await runBrowser(
    "light",
    "T07 events",
    ({ page, fixture, traffic }) => checkEventTargets(page, fixture, traffic),
    {
      seed: seedArtifactTargets,
    },
  );
}, 45_000);

test("T01/T10 built Doctor healthy, unknown and offline states with a usable instance picker", async () => {
  await runBrowser(
    "light",
    "T01/T10 Doctor",
    ({ page, fixture }) => checkDoctorUnavailableStates(page, fixture.origin, fixture.alpha.path),
    {
      viewport: { width: 375, height: 812 },
    },
  );
}, 30_000);

test("T02 built gate collapse policy and passed-stage jump", async () => {
  await runBrowser("light", "T02 states", ({ page, fixture }) =>
    checkGateInitialStates(page, fixture.origin, primaryTask),
  );
}, 30_000);

test("M3–M5 task previews keep accessible GFM and fall back safely when fields are unusable", async () => {
  const fallbackFiles = ["old.md", "malformed.md", "failed.md", "budget.md"];
  await runBrowser(
    "light",
    "M3–M5 preview",
    async ({ page }) => {
      const viewer = await openFiles(page);
      const tree = viewer.getByRole("navigation", { name: "任务文件" });
      const spec = button(tree, "specs/").locator("..");
      const preview = viewer.locator(".file-preview");
      const select = async (name: string) => {
        const request = await requestAfter(
          page,
          taskApi + "/artifact",
          () => button(spec, name).click(),
          (q) => q.get("path") === name,
        );
        return (await (await request.response())!.json()) as { text: string; markdown?: unknown };
      };
      const all = await select("gfm.md");
      const rendered = preview.locator(".markdown-view");
      await shown(rendered.getByRole("heading", { name: "Fixture heading 6", level: 6 }));
      expect(await rendered.locator("ol").getAttribute("start")).toBe("7");
      await shown(rendered.locator("ol li ul li").getByText("Nested fixture", exact));
      expect(await rendered.locator("p br").count()).toBe(1);
      const checkboxes = rendered.getByRole("checkbox");
      expect(await checkboxes.count()).toBe(2);
      expect(await checkboxes.nth(0).isChecked()).toBe(true);
      expect(await checkboxes.nth(1).isChecked()).toBe(false);
      expect(await checkboxes.nth(0).isDisabled()).toBe(true);
      expect(await checkboxes.nth(1).isDisabled()).toBe(true);
      expect(
        await rendered
          .locator("thead th")
          .evaluateAll((cells) => cells.map((cell) => getComputedStyle(cell).textAlign)),
      ).toEqual(["left", "center", "right"]);
      expect(await rendered.locator("tbody td").count()).toBe(3);
      const renderButton = button(viewer, "渲染视图");
      const sourceButton = button(viewer, "原文");
      await sourceButton.focus();
      for (const name of ["代码块", "Markdown 表格"]) {
        await page.keyboard.press("Tab");
        const region = rendered.getByRole("region", { name, ...exact });
        expect(
          await region.evaluate((el) => document.activeElement === el && el.scrollWidth > el.clientWidth),
        ).toBe(true);
      }
      for (const [label, href] of [
        ["fragment", "#fixture"],
        ["HTTP", "http://example.test/"],
        ["Space", "https://example.test/a%20b"],
        ["Mail", "mailto:fixture@localhost"],
        ["decoded word", "https://example.test/reference"],
      ]) {
        const link = rendered.getByRole("link", { name: label, ...exact });
        expect(await link.getAttribute("href")).toBe(href);
        expect(await link.getAttribute("target")).toBe("_blank");
        expect(await link.getAttribute("rel")).toBe("noopener noreferrer");
      }
      expect(await rendered.locator("img, script, iframe, [onerror]").count()).toBe(0);
      expect(await rendered.textContent()).toContain('<script data-fixture="literal">');
      expect(await rendered.textContent()).toContain("Direct alt");
      expect(await rendered.textContent()).toContain("Reference alt");
      expect(await rendered.textContent()).not.toContain(markdownSecret);
      expect(await rendered.getByRole("link", { name: /rejected/ }).count()).toBe(0);
      await sourceButton.click();
      expect(await preview.locator("pre").textContent()).toBe(all.text);
      await renderButton.click();
      await shown(rendered.getByRole("heading", { name: "Fixture heading 6", level: 6 }));

      for (const name of fallbackFiles) {
        const result = await select(name);
        const fallback = preview.locator(".markdown-view");
        await shown(fallback);
        expect((await fallback.textContent()) === result.text).toBe(true);
        expect(await preview.locator("img, script, iframe, [onerror], [href]").count()).toBe(0);
        await sourceButton.click();
        expect((await preview.locator("pre").textContent()) === result.text).toBe(true);
        await renderButton.click();
        expect((await fallback.textContent()) === result.text).toBe(true);
      }
      await select("gfm.md");
      await shown(rendered.getByRole("heading", { name: "Fixture heading 6", level: 6 }));
    },
    {
      viewport: { width: 790, height: 720 },
      seed(fixture) {
        const path = join(fixture.alpha.path, ".workbench/specs", primaryTask);
        writeFixtureFile(join(path, "gfm.md"), fullMarkdown);
        for (const name of fallbackFiles)
          writeFixtureFile(join(path, name), name === "budget.md" ? "*x* ".repeat(9000) : parserFailureText);
      },
      async setup(page) {
        await page.route("**/artifact?**", async (route) => {
          const file = new URL(route.request().url()).searchParams.get("path");
          if (file !== "old.md" && file !== "malformed.md" && file !== "failed.md") return route.continue();
          const response = await route.fetch();
          const body = await response.json();
          delete body.markdown;
          if (file === "malformed.md")
            body.markdown = [
              [
                "p",
                ["Unsafe fallback"],
                { tagName: "iframe", onerror: "window.__browserMarkdownRan = true" },
              ],
              ["a", "javascript:fixture", ["label"]],
              ["iframe", [], { src: embeddingMarker + "/renderer" }],
            ];
          await route.fulfill({ response, json: body });
        });
      },
    },
  );
}, 30_000);

test("M2/M4/M5 records preserve raw text and render unaffected messages alongside fallbacks", async () => {
  const old = "# FIXTURE_OLD_RECORD";
  const malformed = "# FIXTURE_MALFORMED_RECORD";
  const tail = "**Structured recovery sentinel**";
  await runBrowser(
    "dark",
    "M2/M4/M5 records",
    async ({ page }) => {
      await openPanel(page, "会话");
      const inspector = await openSession(page, childSession);
      const structured = inspector.getByLabel("结构化转录", exact);
      await shown(structured.getByRole("heading", { name: "Fixture heading 6", level: 6 }));
      await shown(structured.locator("strong").getByText("Structured recovery sentinel", exact));
      for (const text of [old, malformed, parserFailureText, oversizedProjection]) {
        const record = structured.locator(".markdown-view").filter({ hasText: text.slice(0, 24).trim() });
        await shown(record);
        expect((await record.textContent()) === text).toBe(true);
        expect(await record.locator("h1, strong, em, a, script, img, iframe, [onerror]").count()).toBe(0);
      }
      expect(await structured.locator("script, img, iframe, [onerror]").count()).toBe(0);
      expect(await structured.textContent()).not.toContain(markdownSecret);
      await requestAfter(
        page,
        sessionUrl(childSession),
        () => button(inspector, "Raw JSONL").click(),
        (query) => query.get("view") === "raw",
      );
      const raw = inspector.getByLabel("Raw JSONL 转录");
      await shown(raw.locator("summary").first());
      const oldRecord = raw.locator("details").filter({ hasText: "FIXTURE_OLD_RECORD" });
      await oldRecord.locator("summary").click();
      expect(await oldRecord.locator("pre").textContent()).toContain(old);
    },
    {
      seed(fixture) {
        writeFixtureFile(
          fixture.child,
          rolloutBody(
            childSession,
            [
              turn(1, "markdown-fixture", "task_started"),
              message(2, "assistant", fullMarkdown),
              message(3, "assistant", old),
              message(4, "assistant", malformed),
              message(5, "assistant", parserFailureText),
              message(6, "assistant", oversizedProjection),
              message(7, "assistant", tail),
            ],
            { parent: mainSession },
          ),
        );
      },
      async setup(page) {
        await page.route("**/transcript?**", async (route) => {
          const url = new URL(route.request().url());
          if (url.pathname !== sessionUrl(childSession) || url.searchParams.get("view") === "raw")
            return route.continue();
          const response = await route.fetch();
          const body = await response.json();
          for (const item of body.items) {
            if (item.text === old || item.text === parserFailureText) delete item.markdown;
            if (item.text === malformed) item.markdown = [["a", "javascript:fixture", ["hostile fixture"]]];
          }
          await route.fulfill({ response, json: body });
        });
      },
    },
  );
}, 30_000);

test("registered cockpit, overview, global and lazy evidence extensions mount in the real shell", async () => {
  // Compile the normal browser entrypoint with synthetic declarations in the public registry.
  // No fixture code replaces a shell or intercepts any business API response.
  const registry = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../ui/src/main.tsx")],
    tsconfig: join(import.meta.dir, "../../ui/tsconfig.json"),
    target: "browser",
    plugins: [
      {
        name: "registry-extension-fixtures",
        setup(builder) {
          builder.onLoad({ filter: /\/ui\/src\/registry\/index\.ts$/ }, async ({ path }) => ({
            loader: "ts",
            contents:
              (await Bun.file(path).text()) +
              `
import { createElement } from "react";
for (const slot of ["cockpit", "overview", "global", "cost"] as const) {
  entries.push({
    id: "fixture-" + slot, slot, title: "Fixture " + slot, order: 99,
    defaultOpen: slot !== "cost", lazy: true, topics: ["ledger.milestone"],
    component: (props) => createElement("output", { "data-testid": "fixture-" + slot },
      [props.instanceId, props.taskId, props.workspace?.instance.id,
       props.workflow?.task.task_id, props.task?.task.task_id].map(value => value ?? "-").join("/")),
  });
}
`,
          }));
        },
      },
    ],
  });
  expect(registry.success).toBe(true);
  expect(registry.outputs).toHaveLength(1);
  await runBrowser(
    "light",
    "extension slots",
    async ({ page, fixture, traffic }) => {
      const instancePath = "/api/instances/alpha";
      const taskPath = instancePath + "/tasks/" + primaryTask;
      const marker = (slot: string) => page.getByTestId("fixture-" + slot);
      const dataRequests = () =>
        traffic.paths
          .filter(({ pathname }) => pathname.startsWith("/api/") && pathname !== "/api/events")
          .map(({ pathname }) => pathname);
      await marker("cockpit").getByText("alpha/-/alpha/-/-", exact).waitFor();
      await marker("global").getByText("alpha/-/alpha/-/-", exact).waitFor();
      expect(await marker("overview").count()).toBe(0);
      expect([...new Set(dataRequests())]).toEqual([instancePath + "/workspace"]);
      traffic.paths.length = 0;

      await page.goto(fixture.origin + taskHref("alpha"));
      const overviewValue = `alpha/${primaryTask}/-/${primaryTask}/-`;
      await marker("overview").getByText(overviewValue, exact).waitFor();
      await marker("global").getByText(overviewValue, exact).waitFor();
      expect(await marker("cockpit").count()).toBe(0);
      expect([...new Set(dataRequests())]).toEqual([taskPath + "/workflow"]);

      await page.getByRole("tab", { name: "成本", ...exact }).click();
      const toggle = page.getByRole("button", { name: "Fixture cost", ...exact });
      await toggle.waitFor();
      expect(await marker("overview").count()).toBe(0);
      expect(await marker("global").count()).toBe(0);
      expect(await marker("cost").count()).toBe(0);
      expect(dataRequests()).not.toContain(taskPath);
      await toggle.click();
      await marker("cost").getByText(`alpha/${primaryTask}/-/${primaryTask}/${primaryTask}`, exact).waitFor();
      expect(dataRequests()).toContain(taskPath);
      await toggle.click();
      expect(await marker("cost").count()).toBe(0);
    },
    {
      entry: "/w/alpha",
      setup: async (page) => {
        const body = await registry.outputs[0].text();
        await page.route("**/app.js", (route) => route.fulfill({ contentType: "text/javascript", body }));
      },
    },
  );
}, 30_000);
