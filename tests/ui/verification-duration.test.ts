import { expect, test } from "bun:test";
import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { selectionTask } from "../verify/change-selection-fixture";
import { incrementalFixture } from "../verify/incremental-fixture";
import { browserBuild, taskHref } from "./browser-fixture";
import { fixtureTime, httpFixture, taskPath } from "./http-fixture";

test("T04 real stage durations, source and legacy unknown values reach Observatory", async () => {
  const f = incrementalFixture();
  const http = httpFixture();
  const build = browserBuild();
  try {
    const flag = join(f.s.root, "failure-control");
    const r = f.initial(
      [
        { id: "success" },
        { id: "timeout", argvExtra: "if (existsSync(" + JSON.stringify(flag) + ")) await Bun.sleep(3000);" },
        { id: "nonzero", argvExtra: "if (existsSync(" + JSON.stringify(flag) + ")) process.exit(13);" },
        { id: "skipped", globs: ["never/**"] },
        { id: "always", always: true },
      ],
      { fail_fast: false },
    );
    f.edit(({ extensions }) => {
      extensions.stages.timeout.timeout_ms = 500;
    });
    writeFileSync(flag, "on");
    expect(f.verify(r, "--mode", "all").code).toBe(1);
    const failed = f.evidence().at(-1)!;
    rmSync(flag);
    const next = f.verify(r, "--mode", "all");
    expect(next.code, next.out + next.err).toBe(0);
    const first = f.evidence().at(-1)!;
    const latest = f.run(r, ["always"]).receipt;
    const original = structuredClone(failed);
    for (const stage of original.meta.stages) delete (stage as { duration_ms?: number }).duration_ms;
    f.appendReceipt(r, original);
    const historical = f.evidence().at(-1)!;
    const instance = "duration-fixture";
    http.registry([
      {
        id: instance,
        name: instance,
        root: realpathSync(f.s.work),
        registered_at: fixtureTime,
        last_seen_at: fixtureTime,
      },
    ]);
    await build.prepare();
    const server = http.start({ staticRoot: realpathSync(join(build.dist, "ui")) });
    type Row = {
      seq: number;
      stage: string;
      status: string;
      duration_ms?: number;
      reused_from_seq?: number;
      reused_from_sha?: string;
    };
    const detail = await http.json<{ verification: Row[] }>(server, taskPath(instance, selectionTask));
    const find = (seq: number, stage: string) =>
      detail.verification.find((row) => row.seq === seq && row.stage === stage)!;
    for (const stage of failed.meta.stages) {
      const recorded = (stage as { duration_ms?: number }).duration_ms;
      expect(recorded).toBeGreaterThanOrEqual(0);
      expect(find(failed.seq, stage.stage)).toMatchObject({
        status: stage.exit_code === 0 ? "pass" : "fail",
        duration_ms: recorded,
      });
      expect(find(historical.seq, stage.stage).duration_ms == null).toBe(true);
    }
    expect(find(latest.seq, "timeout")).toMatchObject({
      status: "reused",
      duration_ms: 0,
      reused_from_seq: first.seq,
      reused_from_sha: first.sha,
    });
    expect(find(latest.seq, "skipped")).toMatchObject({ status: "skipped", duration_ms: 0 });
    const browser = await build.launch();
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(6000);
      await page.goto("http://127.0.0.1:" + server.port + taskHref(instance, selectionTask));
      const gate = page
        .locator("details.gate")
        .filter({ has: page.locator("summary > strong").getByText("Verify", { exact: true }) });
      const summary = gate.locator(":scope > summary");
      await summary.waitFor();
      if ((await gate.getAttribute("open")) === null) await summary.click();
      const table = gate.getByRole("table", { name: "回执记录" });
      await table.waitFor();
      for (const id of ["success", "timeout", "nonzero", "skipped"]) {
        const rows = table
          .getByRole("row")
          .filter({ has: page.locator("td > code").getByText(id, { exact: true }) });
        const durations = await rows.locator("td:nth-child(4)").allTextContents();
        const actual = find(failed.seq, id);
        expect(durations.includes(actual.duration_ms + " ms"), id).toBe(true);
        if (id !== "skipped") expect(durations.includes("—"), id).toBe(true);
      }
      const reused = table
        .getByRole("row")
        .filter({ hasText: "#" + first.seq })
        .filter({ hasText: "timeout" });
      expect(await reused.first().locator("td:nth-child(4)").innerText()).toBe("0 ms");
      expect(await reused.first().innerText()).toContain(first.sha);
    } finally {
      await browser.close();
    }
  } finally {
    await http.close();
    build.cleanup();
    f.s.cleanup();
  }
}, 60_000);
