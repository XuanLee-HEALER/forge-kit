import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mainSession, primaryTask } from "./browser-content";
import { browserBuild, browserFixture, observeBrowser, sessionUrl, taskHref } from "./browser-fixture";
import {
  encodeRecord,
  message,
  rolloutBody,
  row,
  sessionFixture,
  sessionListPath,
  taskWithSession,
  type Transcript,
  transcriptPath,
} from "./session-fixture";

for (const view of ["structured", "raw"]) {
  for (const encoding of ["object", "JSON string"]) {
    test(`T04 ${view} hides argv credentials in ${encoding} tool arguments before search`, async () => {
      const f = sessionFixture();
      const task = "argv-regression";
      const session = "argv-session";
      const secret = "SYNTHETIC_ARGV_VALUE_9418";
      const program = "argv-fixture-program";
      try {
        taskWithSession(f.workspace("alpha").ledger!, task, { session });
        const args = { argv: [program, "--token", secret] };
        f.rollout(session, [
          row(1, "response_item", {
            type: "function_call",
            name: "shell",
            call_id: "argv-call",
            arguments: encoding === "object" ? args : JSON.stringify(args),
          }),
        ]);
        f.registry();
        const server = await f.start();
        const route = (q?: string) => transcriptPath("alpha", task, session, q ? { view, q } : { view });
        const page = await f.json<Transcript>(server, route());
        const positive = await f.json<Transcript>(server, route(program.toUpperCase()));
        const privateSearch = await f.json<Transcript>(server, route(secret));
        expect(JSON.stringify(page.items).includes(program)).toBe(true);
        expect(positive.items).toHaveLength(1);
        expect({
          visible: JSON.stringify(page).includes(secret),
          searchHits: privateSearch.items.length,
          searchResponseContainsSecret: JSON.stringify(privateSearch).includes(secret),
        }).toEqual({ visible: false, searchHits: 0, searchResponseContainsSecret: false });
      } finally {
        await f.close();
      }
    });
  }

  test(`T04 ${view} treats encrypted_content record data as opaque`, async () => {
    const f = sessionFixture();
    const task = "encrypted-regression";
    const session = "encrypted-session";
    const topLevel = "SYNTHETIC_TOP_LEVEL_CIPHERTEXT_7201";
    const nested = "SYNTHETIC_NESTED_CIPHERTEXT_7202";
    const following = "Visible message after encrypted records";
    try {
      taskWithSession(f.workspace("alpha").ledger!, task, { session });
      f.rollout(session, [
        row(1, "encrypted_content", { data: topLevel }),
        row(2, "response_item", { type: "encrypted_content", data: nested }),
        message(3, "assistant", following),
      ]);
      f.registry();
      const server = await f.start();
      const route = (q?: string) => transcriptPath("alpha", task, session, q ? { view, q } : { view });
      const page = await f.json<Transcript>(server, route());
      expect(JSON.stringify(page.items).includes(following)).toBe(true);
      const pageBody = JSON.stringify(page);
      const markers = [topLevel, nested];
      const searches = await Promise.all(markers.map((secret) => f.json<Transcript>(server, route(secret))));
      expect({
        visibleCount: markers.filter((secret) => pageBody.includes(secret)).length,
        searchHitCount: searches.flatMap(({ items }) => items).length,
        searchResponseContainsSecret: searches.some((search, index) =>
          JSON.stringify(search).includes(markers[index]),
        ),
        encryptedCount: view === "structured" ? page.total_encrypted : undefined,
      }).toEqual({
        visibleCount: 0,
        searchHitCount: 0,
        searchResponseContainsSecret: false,
        encryptedCount: view === "structured" ? 2 : undefined,
      });
    } finally {
      await f.close();
    }
  });
}

for (const present of [true, false]) {
  test(`T03 opening a ${present ? "named archived child" : "missing archived session"} reads no unrelated JSONL`, async () => {
    const f = sessionFixture();
    const task = "archive-regression";
    const parent = "019b76da-a800-7000-8000-000000000001";
    const child = "019b76da-a800-7000-8000-000000000002";
    const unrelatedArchive = "019b76da-a800-7000-8000-000000000003";
    const unrelatedLive = "019b76da-a800-7000-8000-000000000004";
    const marker = "Named archived child fixture";
    const archived = { archived: true };
    const filename = (id: string) => `rollout-2026-01-01T00-00-00-${id}.jsonl`;
    try {
      const workspace = f.workspace("alpha");
      taskWithSession(workspace.ledger!, task, { session: parent, status: "CLOSED", end: 10 });
      f.summary(workspace.path, task, {
        task_id: task,
        sessions: [{ session_id: parent }, { session_id: child, parent_session_id: parent }],
      });
      const parentPath = f.rollout(parent, [message(1, "assistant", "Named archived parent")], {
        ...archived,
        file: filename(parent),
      });
      f.registry();
      const server = await f.start();
      await f.json(server, transcriptPath("alpha", task, parent, { view: "raw" }));
      const calibration = await server.probe();
      expect(calibration.reads.some(({ path, bytes }) => path === parentPath && bytes > 0)).toBe(true);
      const unrelated = [
        f.rollout(unrelatedArchive, [message(1, "assistant", "Unrelated archive fixture")], {
          ...archived,
          file: filename(unrelatedArchive),
        }),
        f.rollout(unrelatedLive, [message(1, "assistant", "Unrelated live fixture")], {
          file: join("2026/01/01", filename(unrelatedLive)),
        }),
      ];
      const childPath = present
        ? f.rollout(child, [message(2, "assistant", marker)], { ...archived, file: filename(child), parent })
        : undefined;
      const route = transcriptPath("alpha", task, child, { view: "raw" });
      if (childPath) {
        const page = await f.json<Transcript>(server, route);
        expect(JSON.stringify(page.items).includes(marker)).toBe(true);
      } else {
        const response = await f.json(server, route, 404);
        expect(response).toMatchObject({ error: { code: "transcript_unavailable", retryable: true } });
      }
      const access = await server.probe();
      if (childPath) {
        expect(access.reads.some(({ path, bytes }) => path === childPath && bytes > 0)).toBe(true);
      }
      expect({
        reads: access.reads.filter(({ path, bytes }) => unrelated.includes(path) && bytes > 0).length,
        opens: access.entries.filter(
          ({ path, operation }) =>
            unrelated.includes(path) && (operation === "readFile" || operation === "open"),
        ).length,
      }).toEqual({ reads: 0, opens: 0 });
    } finally {
      await f.close();
    }
  });
}

test("B03 task-scoped snapshot.required refreshes the session tree and open transcript", async () => {
  const build = browserBuild();
  const fixture = browserFixture(build.dist);
  try {
    await build.prepare();
    await fixture.start();
    const browser = await build.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(5_000);
      const traffic = observeBrowser(page);
      // Script the connection and its initial snapshot so only the test can trigger later refreshes.
      await page.addInitScript(() => {
        class FixtureEventSource extends EventTarget {
          onopen?: () => void;
          constructor(path: string) {
            super();
            const scope = new URL(path, location.origin).searchParams;
            if (scope.has("task")) {
              Reflect.set(globalThis, "fixtureTaskStream", this);
            }
            queueMicrotask(() => {
              this.onopen?.();
              this.dispatchEvent(
                new MessageEvent("snapshot.required", {
                  data: JSON.stringify({ instance_id: scope.get("instance"), reason: "initial" }),
                }),
              );
            });
          }
          close() {}
        }
        Reflect.set(globalThis, "EventSource", FixtureEventSource);
      });
      await page.goto(fixture.origin + taskHref("alpha"));
      await page.getByRole("tab", { name: "会话", exact: true }).click();
      const panel = page.getByRole("tabpanel", { name: "会话", exact: true });
      const tree = panel.locator(".session-card");
      await tree.getByText(mainSession, { exact: true }).click();
      await panel.getByText("Main transcript fixture", { exact: true }).waitFor();
      const marker = "Refreshed on task snapshot fixture";
      const newChild = "snapshot-child-fixture";
      const day = dirname(fixture.child);
      const mainPath = join(day, `rollout-${mainSession}.jsonl`);
      appendFileSync(mainPath, encodeRecord(message(8, "assistant", marker)));
      const childPath = join(day, `rollout-${newChild}.jsonl`);
      await Bun.write(childPath, rolloutBody(newChild, [], { parent: mainSession }));
      const signalSnapshot = (taskId: string) =>
        page.evaluate((id) => {
          const stream = Reflect.get(globalThis, "fixtureTaskStream") as EventTarget;
          stream.dispatchEvent(
            new MessageEvent("snapshot.required", {
              data: JSON.stringify({ instance_id: "alpha", task_id: id, reason: "sessions_changed" }),
            }),
          );
        }, taskId);
      const list = sessionListPath("alpha", primaryTask);
      const transcript = sessionUrl(mainSession);
      const before = traffic.paths.length;
      await signalSnapshot(primaryTask);
      const refreshed = await Promise.allSettled([
        tree.getByText(newChild, { exact: true }).waitFor(),
        panel.getByText(marker, { exact: true }).waitFor(),
      ]);
      const paths = traffic.paths.slice(before).map(({ pathname }) => pathname);
      expect({
        treeVisible: refreshed[0].status === "fulfilled",
        transcriptVisible: refreshed[1].status === "fulfilled",
        treeRequested: paths.includes(list),
        transcriptRequested: paths.includes(transcript),
      }).toEqual({
        treeVisible: true,
        transcriptVisible: true,
        treeRequested: true,
        transcriptRequested: true,
      });
      const otherTask = traffic.paths.length;
      await signalSnapshot("other-task");
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      );
      expect(
        traffic.paths.slice(otherTask).filter(({ pathname }) => pathname === list || pathname === transcript),
      ).toHaveLength(0);
      expect(traffic.errors).toEqual([]);
    } finally {
      await browser.close();
    }
  } finally {
    try {
      await fixture.close();
    } finally {
      build.cleanup();
    }
  }
}, 30_000);
