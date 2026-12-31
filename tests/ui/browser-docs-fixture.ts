import { expect } from "bun:test";
import { browserBuild } from "./browser-fixture";
import { bookChapter } from "./docs-fixture";

/** Observe both tabs before navigation and exercise mdBook through the packaged top bar. */
export async function checkBrowserDocs(origin: string, workspace: string) {
  const launcher = browserBuild();
  try {
    const browser = await launcher.launch();
    try {
      const context = await browser.newContext({
        colorScheme: "light",
        viewport: { width: 1280, height: 900 },
        serviceWorkers: "block",
      });
      const blocked: string[] = [];
      const violations: string[] = [];
      const cspErrors: string[] = [];
      const jsErrors: string[] = [];
      const assets = new Map<string, number>();
      await context.exposeBinding("recordDocViolation", (_source, directive: string, uri: string) => {
        violations.push(`${directive} ${uri}`);
      });
      await context.addInitScript(() => {
        document.addEventListener("securitypolicyviolation", (event) => {
          void Reflect.get(window, "recordDocViolation")(event.effectiveDirective, event.blockedURI);
        });
      });
      context.on("console", (message) => {
        if (message.type() === "error" && /content.security.policy|\bCSP\b/i.test(message.text())) {
          cspErrors.push(message.text());
        }
      });
      context.on("weberror", (error) => jsErrors.push(error.error().message));
      context.on("response", (response) => {
        const url = new URL(response.url());
        if (url.origin === origin && url.pathname.startsWith("/docs/")) {
          assets.set(url.pathname, response.status());
        }
      });
      await context.route("**/*", async (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) await route.continue();
        else {
          blocked.push(url.href);
          await route.abort();
        }
      });

      const dashboard = await context.newPage();
      dashboard.setDefaultTimeout(5_000);
      const dashboardUrl = origin + "/w/" + workspace;
      await dashboard.goto(dashboardUrl);
      const topbar = dashboard.getByRole("banner");
      const breadcrumb = topbar.getByRole("navigation", { name: "工作台路径" });
      const current = breadcrumb.getByRole("link", { name: workspace, exact: true });
      await current.waitFor({ state: "visible" });
      expect(await current.getAttribute("href")).toBe(`/w/${workspace}`);
      expect(await current.getAttribute("aria-current")).toBe("page");
      const docsLink = topbar.getByRole("link", { name: "文档", exact: true });
      expect(await docsLink.getAttribute("href")).toBe("/docs/");
      expect(await docsLink.getAttribute("target")).toBe("_blank");
      expect(await docsLink.getAttribute("rel")).toBe("noopener noreferrer");

      const [book] = await Promise.all([context.waitForEvent("page", { timeout: 5_000 }), docsLink.click()]);
      book.setDefaultTimeout(5_000);
      await book.waitForURL(origin + "/docs/");
      expect(await book.evaluate(() => window.opener)).toBeNull();
      expect(dashboard.url()).toBe(dashboardUrl);
      expect(await current.getAttribute("aria-current")).toBe("page");
      await breadcrumb.getByRole("link", { name: "工作台", exact: true }).waitFor({ state: "visible" });
      await topbar.getByRole("link", { name: "成本与返工" }).waitFor({ state: "visible" });
      await topbar.getByRole("button", { name: "显示主题" }).waitFor({ state: "visible" });
      await topbar.getByRole("button", { name: "快速跳转" }).click();
      await dashboard.getByRole("dialog", { name: "快速跳转" }).waitFor({ state: "visible" });

      await book.getByRole("button", { name: "Toggle Searchbar" }).click();
      await book.locator("#mdbook-searchbar-outer:not(.searching)").waitFor({ state: "visible" });
      const search = book.getByRole("searchbox");
      await search.pressSequentially("SSE");
      const searchHit = book
        .locator("#mdbook-searchresults")
        .getByRole("link", { name: /SSE 怎样保持页面可恢复/ });
      await searchHit.click();
      const section = "sse-怎样保持页面可恢复";
      await book.waitForURL(
        (url) =>
          url.origin === origin &&
          url.pathname === bookChapter &&
          decodeURIComponent(url.hash) === "#" + section,
      );
      await book.locator(`h2[id="${section}"]`).waitFor({ state: "visible" });
      await book.locator(".mermaid svg").first().waitFor({ state: "visible" });

      const background = () =>
        book.locator("html").evaluate((node) => getComputedStyle(node).backgroundColor);
      const originalColor = await background();
      await book.getByRole("button", { name: "Change theme" }).click();
      // Mermaid reloads the chapter at the same URL when its light/dark mode changes.
      const chapterUrl = book.url();
      await Promise.all([
        book.waitForEvent(
          "framenavigated",
          (frame) => frame === book.mainFrame() && frame.url() === chapterUrl,
        ),
        book.getByRole("menuitem", { name: "Coal", exact: true }).click(),
      ]);
      await book.waitForLoadState("load");
      await book.locator(".mermaid svg").first().waitFor({ state: "visible" });
      expect(await book.locator("html").getAttribute("class")).toMatch(/\bcoal\b/);
      expect(await background()).not.toBe(originalColor);

      expect(assets.get("/docs/")).toBe(200);
      expect(assets.get(bookChapter)).toBe(200);
      for (const asset of [/\/searchindex-[^/]+\.js$/, /\/mermaid-[^/]+\.min\.js$/, /\.css$/, /\.woff2$/]) {
        expect(
          [...assets].some(([path, status]) => status === 200 && asset.test(path)),
          asset.source,
        ).toBe(true);
      }
      expect(blocked).toEqual([]);
      expect(violations).toEqual([]);
      expect(cspErrors).toEqual([]);
      expect(jsErrors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    launcher.cleanup();
  }
}
