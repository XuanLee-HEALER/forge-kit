import { expect, test } from "bun:test";
import { chmodSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Summary } from "../../src/ledger/archive/summary";
import { sandbox } from "../helpers/sandbox";
import { auditCommand } from "./audit-http-fixture";
import { archiveTask } from "./browser-content";
import { browserBuild, browserFixture, taskHref } from "./browser-fixture";
import { type Changes, changesFixture, type Diff, file, gitGraph } from "./changes-fixture";
import { taskPath, writeFixtureFile } from "./http-fixture";

test("shallow history does not authorize a single commit as a root", async () => {
  const f = changesFixture();
  try {
    const g = gitGraph(f);
    f.mount("history", [g.main]);
    const server = f.start();
    const list = (commit: string) =>
      f.http.json<Changes>(server, f.request("history", "changes", { mode: "commit", commit }));
    const diff = (commit: string, path: string) =>
      f.http.json<Diff>(server, f.request("history", "diff", { mode: "commit", commit, path }));

    expect(await list(g.first)).toMatchObject({
      available: true,
      files: [file("shared.txt", "M", 1, 1)],
    });
    expect(await diff(g.first, "shared.txt")).toMatchObject({ available: true, status: "M" });
    expect(f.git(g.dir, ["rev-list", "--parents", "-n", "1", g.first])).toBe(`${g.first} ${g.base}`);

    // Retain both task endpoints and the real parent object while Git observes a truncated history.
    const shallow = join(g.dir, ".git/shallow");
    writeFixtureFile(shallow, g.first + "\n");
    expect(f.git(g.dir, ["rev-parse", "--is-shallow-repository"])).toBe("true");
    expect(f.git(g.dir, ["rev-list", "--parents", "-n", "1", g.first])).toBe(g.first);
    expect(f.git(g.dir, ["cat-file", "-t", g.base])).toBe("commit");

    const rejected = await list(g.first);
    expect(rejected).toMatchObject({ available: false, commits: [], files: [] });
    expect(rejected.warnings.join(" ")).toMatch(/shallow/i);
    const patches = f.patches();
    for (const path of ["stable.txt", "shared.txt"]) {
      const result = await diff(g.first, path);
      expect(result).toMatchObject({ available: false, hunks: [] });
      expect(result.warnings.join(" ")).toMatch(/shallow/i);
      expect(result.raw_patch).toBeUndefined();
    }
    expect(f.patches()).toBe(patches);

    rmSync(shallow);
    expect(await list(g.root)).toMatchObject({
      available: true,
      files: [file("side.txt", "A", 1, 0)],
    });
    expect(await diff(g.root, "side.txt")).toMatchObject({
      available: true,
      hunks: [
        {
          old_start: 0,
          old_count: 0,
          new_start: 1,
          new_count: 1,
          lines: [{ type: "add", old_line: null, new_line: 1, text: "side root" }],
        },
      ],
    });
  } finally {
    await f.close();
  }
}, 25_000);

test("Chrome cost tab presents all nine archived rework metrics and an unknown review round count", async () => {
  const build = browserBuild();
  const fixture = browserFixture(build.dist);
  const cli = sandbox();
  try {
    // Generate a valid v1 archive, then seed distinct totals to detect any mislabeled metric.
    const auditDir = join(fixture.alpha.path, ".workbench/audit");
    chmodSync(auditDir, 0o700);
    rmSync(join(auditDir, archiveTask), { recursive: true });
    auditCommand(
      fixture.alpha.path,
      { ...cli.env, FORGE_CODEX_SESSIONS_DIR: join(cli.root, "empty-sessions") },
      ["ledger", "archive", archiveTask],
    );
    const path = join(auditDir, archiveTask, "summary.json");
    const summary = (await Bun.file(path).json()) as Summary;
    const rework = {
      review_records: 16,
      review_rounds: 8,
      review_blocked: 1,
      review_incomplete: 2,
      verify_failures: 3,
      test_failures: 4,
      lint_failures: 5,
      build_failures: 6,
      spec_amendments: 7,
    };
    await build.prepare();
    await fixture.start();
    const browser = await build.launch();
    try {
      console.info(`Cost tab browser Chrome ${browser.version()}`);
      const page = await browser.newPage();
      page.setDefaultTimeout(5000);
      const cost = `${taskPath("alpha", archiveTask)}/cost`;
      for (const rounds of [rework.review_rounds, null]) {
        const counters = { ...rework, review_rounds: rounds };
        writeFixtureFile(path, JSON.stringify({ ...summary, rework: counters }));
        await page.goto(fixture.origin + taskHref("alpha", archiveTask));
        const open = page.getByRole("tab", { name: "成本", exact: true });
        await open.waitFor({ state: "visible" });
        // The initial live connection revalidates resources and can cancel an in-flight read.
        await page.getByRole("status", { name: "实时连接", exact: true }).waitFor({ state: "visible" });
        const [response] = await Promise.all([
          page.waitForResponse((response) => new URL(response.url()).pathname === cost),
          open.click(),
        ]);
        expect(response.status()).toBe(200);
        expect(await response.json()).toMatchObject({ rework: counters });

        const panel = page.getByRole("tabpanel", { name: "成本", exact: true });
        const details = panel.getByLabel("返工明细");
        await details.waitFor({ state: "visible" });
        const rows = await details
          .locator("div")
          .evaluateAll((items) =>
            items.map((row) => [row.querySelector("dt")?.textContent, row.querySelector("dd")?.textContent]),
          );
        expect(rows).toHaveLength(9);
        expect(Object.fromEntries(rows)).toEqual({
          评审记录数: "16",
          评审轮数: rounds === null ? "—" : "8",
          评审受阻: "1",
          评审未完成: "2",
          验证失败: "3",
          测试失败: "4",
          "Lint 失败": "5",
          构建失败: "6",
          规格修订: "7",
        });
      }
    } finally {
      await browser.close();
    }
  } finally {
    await fixture.close();
    build.cleanup();
    cli.cleanup();
  }
}, 30_000);
