import { expect } from "bun:test";
import { dirname, join } from "node:path";
import type { Locator, Page, Route } from "playwright-core";
import { sandbox } from "../helpers/sandbox";
import { childSession, cipherSecret, mainSession, primaryTask } from "./browser-content";
import type { browserFixture } from "./browser-fixture";
import { writeFixtureFile } from "./http-fixture";
import { message, rolloutBody, row, toolCall, toolOutput, turn } from "./session-fixture";

export const otherTask = "other-task";
export const lastSession = "fixture-session-29";
export const lastChange = "last-fixture.txt";
export const lastFile = "last-artifact.txt";
export const longPath = "wide-" + "segment".repeat(23) + ".md";
export const toolCommand = "polish-fixture-tool";
export const countedAnswer = "Counted fixture answer";
export const wideLine = "fixture-wide-column-".repeat(16);
export const finalDiff = "Fixture last patch row";
export const finalMarkdown = "Fixture end of Markdown";
export const markdownSource = [
  "# Wide Markdown fixture",
  "| Wide heading | Second heading |\n| --- | --- |\n| `" + wideLine + "` | `" + wideLine + "` |",
  "```text\n" + wideLine + "\n" + "fixture code line\n".repeat(35) + "```",
  Array.from({ length: 45 }, (_, i) => "Fixture paragraph " + i).join("\n\n"),
  "## " + finalMarkdown,
].join("\n\n");

const encrypted = (index: number) =>
  row(index, "response_item", { type: "reasoning", encrypted_content: cipherSecret });

export const layoutRecords = [
  turn(1, "fixture-turn", "task_started"),
  message(2, "user", "Fixture question without reasoning"),
  encrypted(3),
  encrypted(4),
  toolCall(5, "polish-tool", JSON.stringify({ command: toolCommand })),
  toolOutput(6, "polish-tool", "Tool details fixture\n".repeat(200) + "Fixture end of tool output", true),
  encrypted(7),
  message(8, "assistant", countedAnswer),
  message(9, "assistant", "Fixture answer without reasoning"),
  ...Array.from({ length: 35 }, (_, i) => message(10 + i, "assistant", "Fixture paged answer " + i)),
];

/** Populate real Codex, Git and artifact inputs that exceed any tested viewport height. */
export function seedLongPanels(fixture: ReturnType<typeof browserFixture>) {
  writeFixtureFile(
    fixture.child,
    rolloutBody(childSession, layoutRecords, { parent: mainSession, role: "implementer" }),
  );
  for (let i = 0; i < 30; i++) {
    const id = "fixture-session-" + String(i).padStart(2, "0");
    writeFixtureFile(
      join(dirname(fixture.child), "rollout-" + id + ".jsonl"),
      rolloutBody(id, [message(2, "assistant", "Long tree branch " + i)], {
        parent: mainSession,
        role: "explorer",
      }),
    );
  }
  const root = fixture.alpha.path;
  const repo = sandbox();
  try {
    repo.git(root, "init", "-b", "fixture-polish");
    repo.git(root, "config", "user.name", "Fixture");
    repo.git(root, "config", "user.email", "fixture@example.invalid");
    repo.git(root, "commit", "--allow-empty", "-m", "Fixture base");
    const base = repo.git(root, "rev-parse", "HEAD").trim();
    for (let i = 0; i < 62; i++) {
      const number = String(i).padStart(2, "0");
      writeFixtureFile(join(root, "fixtures", "item-" + number + ".txt"), "Fixture change " + number);
      for (const scope of ["spec", "run"] as const) {
        writeFixtureFile(
          artifactFile(fixture, "alpha", primaryTask, "long/item-" + number + ".txt", scope),
          number,
        );
      }
    }
    writeFixtureFile(
      join(root, "fixtures", lastChange),
      [wideLine, ...Array.from({ length: 88 }, (_, i) => "Fixture patch row " + i), finalDiff].join("\n") +
        "\n",
    );
    repo.git(root, "add", "--", "fixtures");
    repo.git(root, "commit", "-m", "Fixture long changes");
    const head = repo.git(root, "rev-parse", "HEAD").trim();
    fixture.alpha.ledger!.attachRepo({
      task_id: primaryTask,
      repo: ".",
      branch: "fixture-polish",
      base_sha: base,
      head_sha: head,
      worktree: root,
    });
  } finally {
    repo.cleanup();
  }

  for (const scope of ["spec", "run"] as const) {
    writeFixtureFile(
      artifactFile(fixture, "alpha", primaryTask, "long/" + lastFile, scope),
      "Fixture last " + scope,
    );
  }
  writeFixtureFile(artifactFile(fixture, "alpha", primaryTask, longPath), markdownSource);
}

export function artifactFile(
  fixture: ReturnType<typeof browserFixture>,
  instance: "alpha" | "bravo",
  task: string,
  file: string,
  scope: "spec" | "run" = "spec",
) {
  return join(fixture[instance].path, ".workbench", scope === "spec" ? "specs" : "runs", task, file);
}

export const images = [
  { name: "preview.png", mime: "image/png", width: 67, height: 31, color: "#bd301c" },
  { name: "wide.webp", mime: "image/webp", width: 1400, height: 153, color: "#2a8c5a" },
  { name: "photo.jpg", mime: "image/jpeg", width: 131, height: 53, color: "#354bb1" },
  { name: "preview.png", mime: "image/png", width: 83, height: 47, color: "#552299" },
  { name: "preview.png", mime: "image/png", width: 105, height: 57, color: "#2c6687" },
  { name: "preview.png", mime: "image/png", width: 119, height: 71, color: "#ce9e41" },
] as const;

export type FixtureImage = (typeof images)[number] & { bytes: Buffer };

/** Use Chrome's encoders to create genuine same-origin media samples with known dimensions and pixels. */
export async function makeImages(page: Page): Promise<FixtureImage[]> {
  const data = await page.evaluate(
    (fixtures) =>
      fixtures.map(({ mime, width, height, color }) => {
        const canvas = Object.assign(document.createElement("canvas"), { width, height });
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, width, height);
        return canvas.toDataURL(mime);
      }),
    images,
  );
  return images.map((image, index) => {
    const prefix = "data:" + image.mime + ";base64,";
    expect(data[index].startsWith(prefix)).toBe(true);
    return { ...image, bytes: Buffer.from(data[index].slice(prefix.length), "base64") };
  });
}

/** Hold the actual upstream response, including binary bytes, before delivering it to Chrome. */
export async function holdArtifact(
  page: Page,
  fixture: ReturnType<typeof browserFixture>,
  endpoint: "artifact" | "artifact-media",
  instance: string,
  task: string,
  path: string,
) {
  const filter = (url: URL) =>
    url.origin === fixture.origin &&
    url.pathname === `/api/instances/${instance}/tasks/${task}/${endpoint}` &&
    url.searchParams.get("path") === path;
  const arrived = Promise.withResolvers<number>();
  const gate = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const handler = async (route: Route) => {
    try {
      const reply = await route.fetch();
      const body = await reply.body();
      arrived.resolve(reply.status());
      await gate.promise;
      // Chrome can discard an old image navigation before its queued bytes arrive.
      await route.fulfill({ response: reply, body }).catch(() => {});
    } catch (error) {
      arrived.reject(error);
    } finally {
      done.resolve();
    }
  };
  await page.route(filter, handler, { times: 1 });
  return {
    async status() {
      const expiry = AbortSignal.timeout(6000);
      await Promise.race([
        arrived.promise,
        new Promise((_, reject) =>
          expiry.addEventListener("abort", () => reject(new Error("No held response for " + path)), {
            once: true,
          }),
        ),
      ]);
      return arrived.promise;
    },
    async release() {
      gate.resolve();
      await done.promise;
    },
    async close() {
      gate.resolve();
      await page.unroute(filter, handler);
    },
  };
}

/** Sample document and panel positions after a native wheel gesture over the long content. */
export async function wheelDocument(page: Page, content: Locator) {
  await content.evaluate((node) => node.scrollIntoView({ block: "center" }));
  const before = await content.evaluate((node) => {
    const style = getComputedStyle(node);
    const box = node.getBoundingClientRect();
    return {
      maxHeight: style.maxHeight,
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
      scrollTop: node.scrollTop,
      documentY: scrollY,
      x: Math.max(2, (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2),
      y: (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2,
      room: document.documentElement.scrollHeight - innerHeight - scrollY,
    };
  });
  expect(before.maxHeight).toBe("none");
  expect(before.scrollHeight).toBeLessThanOrEqual(before.clientHeight + 1);
  await page.mouse.move(before.x, before.y);
  await page.mouse.wheel(0, before.room > 200 ? 180 : -180);
  await page.waitForFunction((y) => scrollY !== y, before.documentY);
  expect(await content.evaluate((node) => node.scrollTop)).toBe(before.scrollTop);
}
