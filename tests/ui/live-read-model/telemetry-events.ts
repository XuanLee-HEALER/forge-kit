import { Database } from "bun:sqlite";
import { readLedgerSchemaVersion } from "../../../src/ledger/base/schema-version";
import type { HomeData } from "../../../ui/src/telemetry/types";
import { Ledger } from "../../../src/ledger/store";
import { type Checks, type Fixture, until } from "./harness";
import { withBrowser, traffic, visible } from "./telemetry-stage";

/** Observe the actual browser's native EventSource through Chromium's network protocol. */
export async function telemetryEvents(f: Fixture, c: Checks) {
  const alpha = f.workspace("alpha");
  f.workspace("beta");
  f.workspace("gamma");
  await f.start();
  await withBrowser(f, c, {}, async (browser, context) => {
    const page = await context.newPage();
    const log = traffic(page);
    const cdp = await context.newCDPSession(page);
    const frames: {
      at: number;
      event: string;
      id: string;
      instance: string | null;
      task: string | null;
      available: boolean | null;
      reason: string | null;
      resource: string | null;
    }[] = [];
    const receipts: Record<string, unknown>[] = [];
    // The traffic listener records this response synchronously before this listener runs.
    // Keep only synthetic IDs and availability fields from the actual browser response.
    const homeBodies = new Map<number, ReturnType<typeof sanitize> | null>();
    function sanitize(body: HomeData) {
      return body.instances.map((row) => ({
        id: row.id,
        online: row.online,
        unavailableReason: Boolean(row.unavailable_reason),
        activeTaskCount: row.active_task_count,
        health: row.health.status,
        tasks: row.active_tasks?.map((task) => task.task_id) ?? null,
      }));
    }
    page.on("response", async (response) => {
      if (new URL(response.url()).pathname !== "/api/home") return;
      const id = log.responses.at(-1)?.id;
      if (id === undefined || id < 0) return;
      try {
        homeBodies.set(id, sanitize(await response.json()));
      } catch {
        homeBodies.set(id, null);
      }
    });
    async function verifyHealthResponse(id: number, available: boolean) {
      const body = await until(
        async () => homeBodies.get(id),
        (value) => value !== undefined,
      );
      receipts.push({ event: "instance.health body", available, requestId: id, instances: body });
      const alpha = body?.find((row) => row.id === "alpha");
      const beta = body?.find((row) => row.id === "beta");
      c.assert(
        "T08 same-request beta preserved",
        beta?.online === true && beta.tasks?.includes("shared-task"),
      );
      c.assert(
        "T08 same-request alpha " + (available ? "restored" : "unavailable"),
        available
          ? alpha?.online === true && !alpha.unavailableReason && alpha.tasks?.includes("event-task")
          : alpha?.unavailableReason &&
              alpha.tasks === null &&
              alpha.activeTaskCount === null &&
              alpha.health === "error",
      );
    }
    c.observations.events = { browser: browser.version(), frames, receipts, ...log };
    try {
      await cdp.send("Network.enable");
      cdp.on("Network.eventSourceMessageReceived", (message) => {
        const data = JSON.parse(message.data);
        frames.push({
          at: performance.now(),
          event: message.eventName,
          id: message.eventId,
          instance: data.instance_id ?? null,
          task: data.task_id ?? null,
          available: data.available ?? null,
          reason: data.reason ?? null,
          resource: data.resource ?? null,
        });
      });
      const affectsHome = (frame: (typeof frames)[number]) =>
        ["registry.updated", "ledger.milestone", "approval.changed", "instance.health"].includes(
          frame.event,
        ) ||
        (frame.event === "snapshot.required" && frame.reason !== "initial") ||
        (frame.event === "readmodel.updated" && frame.resource === "home");
      async function settled() {
        await until(async () => {
          const active = log.requests
            .filter((r) => r.path === "/api/home")
            .some(
              (r) =>
                !log.responses.some((response) => response.id === r.id) &&
                !log.errors.some((error) => error.requestId === r.id),
            );
          return !active && (await page.locator(".freshness-status:not([data-state])").isVisible());
        }, Boolean);
      }
      async function trigger(
        event: string,
        change: () => void,
        expected: () => Promise<unknown>,
        match: (frame: (typeof frames)[number]) => boolean = () => true,
        verifyResponse?: (id: number) => Promise<void>,
      ) {
        await settled();
        const offset = frames.length;
        const requests = log.requests.length;
        change();
        const frame = await until(
          async () =>
            frames.slice(offset).find((frame) => frame.event === event && affectsHome(frame) && match(frame)),
          Boolean,
          30_000,
        ).catch((error) => {
          if (error instanceof Error && error.message === "bounded convergence timeout") return undefined;
          throw error;
        });
        if (!frame?.id) {
          c.incomplete.push("T08 missing actual browser frame " + event);
          receipts.push({ event, missing: "frame" });
          return;
        }
        const request = await until(
          async () => log.requests.slice(requests).find((r) => r.path === "/api/home" && r.at >= frame.at),
          Boolean,
          30_000,
        ).catch((error) => {
          if (error instanceof Error && error.message === "bounded convergence timeout") return undefined;
          throw error;
        });
        if (!request) {
          c.incomplete.push("T08 missing post-frame request " + event);
          receipts.push({ event, frame, missing: "request" });
          return;
        }
        const competing = frames.find(
          (other) => other.at > frame.at && other.at <= request.at && affectsHome(other),
        );
        const response = await until(
          async () => log.responses.find((r) => r.id === request.id),
          Boolean,
        ).catch((error) => {
          if (error instanceof Error && error.message === "bounded convergence timeout") return undefined;
          throw error;
        });
        if (!response || competing) {
          c.incomplete.push("T08 incomplete attribution " + event);
          receipts.push({ event, frame, request, response, competing });
          return;
        }
        c.assert("T08 response status " + event, response.status === 200);
        if (verifyResponse) await verifyResponse(request.id);
        await until(expected, Boolean, 30_000);
        log.boundary(c, event + " L0", requests, ["/api/home"]);
        receipts.push({ event, frame, request, response, finalDom: true });
      }
      const bodyHas = (pattern: RegExp) =>
        page
          .locator("body")
          .innerText()
          .then((text) => pattern.test(text));
      function write(action: (ledger: Ledger) => void) {
        const ledger = new Ledger(alpha.path);
        try {
          action(ledger);
        } finally {
          ledger.closeDb();
        }
      }
      try {
        await page.goto(f.origin + "/");
        await visible(c, "T08 alpha", page.locator('a[href="/w/alpha"]'));
        // The native connected marker is an SSE comment, which Chromium does not dispatch as an event.
        await visible(c, "T08 native EventSource connected", page.locator('[data-connection="connected"]'));
        c.assert(
          "T08 global SSE HTTP open",
          log.responses.some((r) => r.path === "/api/events" && r.status === 200),
        );
        // Initial read completions and health are independent of the registry mutation.
        await until(
          async () =>
            ["alpha", "beta", "gamma"].every(
              (id) =>
                frames.some((f) => f.event === "instance.health" && f.instance === id && f.available) &&
                frames.some(
                  (f) => f.event === "readmodel.updated" && f.instance === id && f.resource === "home",
                ),
            ),
          Boolean,
        );
        await visible(c, "T08 initial gamma", page.locator('a[href="/w/gamma"]'));
        await trigger(
          "registry.updated",
          () => {
            const index = f.entries.findIndex((entry) => entry.id === "gamma");
            if (index < 0) throw new Error("fixture registration missing");
            f.entries.splice(index, 1);
            f.registry();
          },
          async () => !(await page.locator('a[href="/w/gamma"]').isVisible()),
        );
        await trigger(
          "ledger.milestone",
          () => {
            c.assert("T08 writer success", f.writer(alpha.path, "event-task").code === 0);
          },
          () => bodyHas(/Independent writer fixture/),
          (frame) => frame.task === "event-task",
        );
        await trigger(
          "readmodel.updated",
          () => {
            c.assert("T08 second writer success", f.writer(alpha.path, "second-event-task").code === 0);
          },
          () => page.locator('a[href="/w/alpha/tasks/second-event-task"]').isVisible(),
          (frame) => frame.instance === "alpha",
        );
        await trigger(
          "approval.changed",
          () =>
            write((ledger) => {
              ledger.recordBlocker({
                task_id: "event-task",
                blocker_id: "event-blocker",
                action: "open",
                summary: "Event blocker fixture",
              });
            }),
          async () => {
            const row = page
              .locator("tr")
              .filter({ has: page.locator('a[href="/w/alpha/tasks/event-task"]') });
            return (await row.locator("td").nth(3).innerText()) === "1";
          },
          (frame) => frame.instance === "alpha",
        );
        // Same legal fixture mutation used by the existing watcher regression for tasks_changed.
        await trigger(
          "snapshot.required",
          () =>
            write((ledger) => {
              ledger.db
                .query("UPDATE tasks SET title=?, updated_at=? WHERE task_id=?")
                .run("Renamed fixture task", new Date().toISOString(), "event-task");
            }),
          () => bodyHas(/Renamed fixture task/),
          (frame) => frame.instance === "alpha" && frame.reason === "tasks_changed",
        );
        // Change only the synthetic ledger schema marker. The database and root identities
        // remain bound while actual watcher and projection reads reject the incompatible schema.
        function schemaMarker(version?: number) {
          const db = new Database(alpha.dbPath);
          try {
            if (version !== undefined) db.run(`PRAGMA user_version=${version}`);
            return readLedgerSchemaVersion(db);
          } finally {
            db.close();
          }
        }
        const schemaVersion = schemaMarker();
        if (schemaVersion === undefined) throw new Error("fixture schema marker missing");
        const alphaPanel = page
          .locator(".telemetry-instance")
          .filter({ has: page.locator('a[href="/w/alpha"]') });
        const betaPanel = page
          .locator(".telemetry-instance")
          .filter({ has: page.locator('a[href="/w/beta"]') });
        const unavailableHint = alphaPanel.getByText(/工作台离线|工作台暂不可用/);
        const betaTask = betaPanel.locator('a[href="/w/beta/tasks/shared-task"]');
        try {
          await trigger(
            "instance.health",
            () => c.assert("T08 synthetic ledger read fault", schemaMarker(0) === 0),
            () => alphaPanel.getByText(/工作台暂不可用/).isVisible(),
            (frame) => frame.instance === "alpha" && frame.available === false,
            (id) => verifyHealthResponse(id, false),
          );
          await until(() => alphaPanel.getByText(/工作台暂不可用/).isVisible(), Boolean);
          c.assert("T08 independent beta preserved", await betaTask.isVisible());
          c.assert(
            "T08 alpha old task withdrawn",
            !(await alphaPanel.locator('a[href="/w/alpha/tasks/event-task"]').isVisible()),
          );
        } finally {
          // Restore the marker even when the failure observation did not converge.
          c.assert("T08 synthetic ledger schema restored", schemaMarker(schemaVersion) === schemaVersion);
        }
        const unavailable = frames.findLast(
          (frame) =>
            frame.event === "instance.health" && frame.instance === "alpha" && frame.available === false,
        );
        c.assert("T08 actual unavailable frame", Boolean(unavailable));
        const restored = await until(
          async () =>
            frames.find(
              (frame) =>
                frame.event === "instance.health" &&
                frame.instance === "alpha" &&
                frame.available === true &&
                frame.at > (unavailable?.at ?? Infinity),
            ),
          Boolean,
        );
        if (!restored) throw new Error("missing restored health frame");
        const restoredResponse = await until(
          async () =>
            log.responses.find(
              (response) =>
                response.status === 200 &&
                log.requests.some(
                  (request) =>
                    request.id === response.id && request.path === "/api/home" && request.at >= restored.at,
                ),
            ),
          Boolean,
        );
        if (!restoredResponse) throw new Error("missing restored health response");
        const restoredRequest = log.requests.find((request) => request.id === restoredResponse.id);
        receipts.push({
          event: "instance.health recovered",
          frame: restored,
          request: restoredRequest,
          response: restoredResponse,
        });
        await verifyHealthResponse(restoredResponse.id, true);
        c.assert("T08 recovered beta preserved", await betaTask.isVisible());
        await visible(c, "T08 restored task", alphaPanel.getByText("Renamed fixture task", { exact: true }));
        c.assert("T08 recovered alpha hint cleared", !(await unavailableHint.isVisible()));
        log.boundary(c, "T08 entire L0", 0, ["/api/home"]);
      } finally {
        if (log.errors.some((e) => e.kind !== "requestfailed"))
          c.failed.push("T08 unexpected console/page errors");
        else c.passed.push("T08 zero console/page errors");
        if (log.errors.some((e) => e.kind === "requestfailed"))
          c.failed.push("T08 unexpected request failure");
        else c.passed.push("T08 zero request failures");
      }
    } finally {
      await cdp.detach();
    }
  });
}
