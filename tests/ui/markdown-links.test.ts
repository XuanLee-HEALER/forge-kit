import { expect, test } from "bun:test";
import { join } from "node:path";
import type { Browser, Locator } from "playwright-core";
import { childSession, mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, requestAfter, sessionUrl, taskHref } from "./browser-fixture";
import { taskPath, writeFixtureFile } from "./http-fixture";
import { message, rolloutBody, type Transcript, turn } from "./session-fixture";

const bareUrls = [
  "http://localhost:4444/foo",
  "https://intranet/guide",
  "https://example.org/__init__.py",
  "https://example.org/?a=1&amp;b=2",
];
const email = "fixture@localhost";
const relativeLabel = "Relative email target";
const source = [...bareUrls, `<${email}>`, `[${relativeLabel}](${email})`].join("\n\n");
const links = [...bareUrls.map((url) => [url, url]), [email, "mailto:" + email]];
const expected = {
  text: source,
  markdown: [...links.map(([label, href]) => ["p", [["a", href, [label]]]]), ["p", [relativeLabel]]],
  anchors: links.map(([label, href]) => [label, href, "_blank", "noopener noreferrer"]),
};

async function renderedLinks(rendered: Locator) {
  await rendered.getByText(relativeLabel, { exact: true }).waitFor({ state: "visible" });
  return rendered
    .locator("a")
    .evaluateAll((anchors) =>
      anchors.map((anchor) => [
        anchor.textContent,
        anchor.getAttribute("href"),
        anchor.getAttribute("target"),
        anchor.getAttribute("rel"),
      ]),
    );
}

test("Markdown previews and agent records preserve complete URL and email autolinks in HTTP and Chrome", async () => {
  const build = browserBuild();
  const fixture = browserFixture(build.dist);
  let browser: Browser | undefined;
  try {
    writeFixtureFile(join(fixture.alpha.path, ".workbench/specs", primaryTask, "links.md"), source);
    writeFixtureFile(
      fixture.child,
      rolloutBody(
        childSession,
        [turn(1, "markdown-links", "task_started"), message(2, "assistant", source)],
        { parent: mainSession },
      ),
    );
    await build.prepare();
    await fixture.start();
    browser = await build.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(fixture.origin + taskHref("alpha"));

    await page.getByRole("tab", { name: "文件与事件", exact: true }).click();
    const files = page.getByRole("tabpanel", { name: "文件与事件", exact: true });
    await files.getByRole("button", { name: "规格与运行文件", exact: true }).click();
    const artifactRequest = await requestAfter(
      page,
      taskPath("alpha", primaryTask) + "/artifact",
      () => files.getByRole("button", { name: "links.md", exact: true }).click(),
      (query) => query.get("path") === "links.md",
    );
    const preview = (await artifactRequest.response())!;
    expect(preview.status()).toBe(200);
    const { text, markdown } = await preview.json();
    const previewLinks = {
      text,
      markdown,
      anchors: await renderedLinks(files.locator(".file-preview .markdown-view")),
    };

    await page.getByRole("tab", { name: "会话", exact: true }).click();
    const transcriptRequest = await requestAfter(page, sessionUrl(childSession), () =>
      page
        .locator(".session-card")
        .filter({ has: page.getByText(childSession, { exact: true }) })
        .click(),
    );
    const transcript = (await transcriptRequest.response())!;
    expect(transcript.status()).toBe(200);
    const { items } = (await transcript.json()) as Transcript;
    const agent = items.find(({ kind }) => kind === "agent_message");
    const agentLinks = {
      text: agent?.text,
      markdown: agent?.markdown,
      anchors: await renderedLinks(page.getByLabel("结构化转录", { exact: true }).locator(".markdown-view")),
    };
    expect({ preview: previewLinks, agent: agentLinks }).toEqual({ preview: expected, agent: expected });
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        await fixture.close();
      } finally {
        build.cleanup();
      }
    }
  }
}, 30_000);

test("Markdown previews stay available during long indentation and preserve inline autolinks", async () => {
  const intranet = "https://intranet/guide";
  const local = "http://localhost:4444/foo";
  const address = "foo@a.b";
  const mailto = "mailto:" + address;
  const arrayQuery = "https://example.org/a_b?x[]=1";
  const inlineSource = [
    "详见" + intranet,
    "BASE_URL=" + local,
    address,
    mailto,
    arrayQuery,
    relativeLabel,
  ].join("\n\n");
  // A pipe anywhere in the document activates the table scan over the long whitespace line.
  const pipeParagraph = "left | right";
  const artifactSource = [inlineSource, " ".repeat(114729), pipeParagraph].join("\n\n");
  const inlineLinks = [
    ["详见", intranet, intranet],
    ["BASE_URL=", local, local],
    ["", address, mailto],
    ["mailto:", address, mailto],
    ["", arrayQuery, arrayQuery],
  ];
  const inlineMarkdown = [
    ...inlineLinks.map(([prefix, label, href]) => ["p", [...(prefix ? [prefix] : []), ["a", href, [label]]]]),
    ["p", [relativeLabel]],
  ];
  const anchors = inlineLinks.map(([, label, href]) => [label, href, "_blank", "noopener noreferrer"]);

  const build = browserBuild();
  const fixture = browserFixture(build.dist);
  let browser: Browser | undefined;
  try {
    writeFixtureFile(
      join(fixture.alpha.path, ".workbench/specs", primaryTask, "inline-links.md"),
      artifactSource,
    );
    writeFixtureFile(
      fixture.child,
      rolloutBody(
        childSession,
        [turn(1, "inline-links", "task_started"), message(2, "assistant", inlineSource)],
        {
          parent: mainSession,
        },
      ),
    );
    await build.prepare();
    await fixture.start();

    const artifactUrl =
      fixture.origin + taskPath("alpha", primaryTask) + "/artifact?scope=spec&path=inline-links.md";
    const signal = AbortSignal.timeout(5000);
    const [preview, health] = await Promise.all([
      fetch(artifactUrl, { signal, proxy: "" }).then(async (response) => {
        expect(response.status).toBe(200);
        return response.json();
      }),
      fetch(fixture.origin + "/api/health", { signal, proxy: "" }).then(async (response) => {
        expect(response.status).toBe(200);
        return response.json();
      }),
    ]);
    expect(health.status).toBe("running");
    expect(preview.text).toBe(artifactSource);
    expect(preview.markdown).toEqual([...inlineMarkdown, ["p", [pipeParagraph]]]);

    browser = await build.launch();
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(fixture.origin + taskHref("alpha"));
    await page.getByRole("tab", { name: "文件与事件", exact: true }).click();
    const files = page.getByRole("tabpanel", { name: "文件与事件", exact: true });
    await files.getByRole("button", { name: "规格与运行文件", exact: true }).click();
    await files.getByRole("button", { name: "inline-links.md", exact: true }).click();
    expect(await renderedLinks(files.locator(".file-preview .markdown-view"))).toEqual(anchors);

    await page.getByRole("tab", { name: "会话", exact: true }).click();
    const transcriptRequest = await requestAfter(page, sessionUrl(childSession), () =>
      page
        .locator(".session-card")
        .filter({ has: page.getByText(childSession, { exact: true }) })
        .click(),
    );
    const transcript = (await transcriptRequest.response())!;
    expect(transcript.status()).toBe(200);
    const { items } = (await transcript.json()) as Transcript;
    const agent = items.find(({ kind }) => kind === "agent_message");
    expect(agent?.text).toBe(inlineSource);
    expect(agent?.markdown).toEqual(inlineMarkdown);
    const rendered = page.getByLabel("结构化转录", { exact: true }).locator(".markdown-view");
    expect(await renderedLinks(rendered)).toEqual(anchors);
  } finally {
    try {
      await browser?.close();
    } finally {
      try {
        await fixture.close();
      } finally {
        build.cleanup();
      }
    }
  }
}, 30_000);
