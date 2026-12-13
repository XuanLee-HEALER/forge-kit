import { expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { auditCommand } from "./audit-http-fixture";
import { type Changes, changesFixture, type Diff, file } from "./changes-fixture";
import { httpFixture, instancePath, openTask, writeFixtureFile } from "./http-fixture";

test("G02 instance cost rejects a redirected ancestor of its registered root", async () => {
  const f = httpFixture();
  try {
    const alpha = f.workspace("alpha");
    const bravo = f.workspace("bravo");
    const foreignTask = "foreign-cost-boundary";
    openTask(alpha.ledger!, "unarchived-task");
    openTask(bravo.ledger!, foreignTask);
    auditCommand(bravo.path, f.env, ["ledger", "archive", foreignTask]);

    const parent = join(f.root, "registered-parent");
    const redirect = join(f.root, "foreign-parent");
    const registeredRoot = join(parent, "workspace");
    const foreignRoot = join(redirect, "workspace");
    mkdirSync(parent);
    mkdirSync(redirect);
    renameSync(alpha.path, registeredRoot);
    renameSync(bravo.path, foreignRoot);
    f.registry(
      f.entries.map((entry) => ({ ...entry, root: entry.id === "alpha" ? registeredRoot : foreignRoot })),
    );

    const server = f.start();
    const cost = (id: string) => instancePath(id) + "/cost?days=all";
    const own = await f.json(server, cost("alpha"));
    expect(own).toMatchObject({ coverage: { matched_tasks: 1, missing_summaries: 1 } });
    expect(await f.json(server, cost("bravo"))).toMatchObject({
      rework_top: [{ task_id: foreignTask }],
    });

    const parked = join(f.root, "parked-parent");
    renameSync(parent, parked);
    symlinkSync(redirect, parent);
    const offline = await f.json(server, instancePath("alpha") + "/overview", 503);
    expect(offline).toMatchObject({ error: { code: "instance_offline", retryable: true } });
    expect(await f.json(server, cost("alpha"), 503)).toEqual(offline);

    unlinkSync(parent);
    renameSync(parked, parent);
    expect(await f.json(server, cost("alpha"))).toEqual(own);
  } finally {
    await f.close();
  }
});

test("G02 G03 an attached checkout with a damaged .git cannot use its parent repository", async () => {
  const f = changesFixture();
  try {
    const parent = f.a.path;
    const nested = join(parent, "app");
    const path = "story.txt";
    const title = "parent-history-boundary";
    const body = "parent-patch-boundary";
    f.configure(parent, ["app"]);
    f.init(parent);
    writeFixtureFile(join(parent, path), "before\n");
    const base = f.commit(parent, "Base", [path]);
    writeFixtureFile(join(parent, path), body + "\n");
    const head = f.commit(parent, title, [path]);
    f.git(parent, ["clone", "--quiet", "--local", parent, nested]);
    f.mount("nested", [{ repo: "app", branch: "feature", base_sha: base, head_sha: head, worktree: nested }]);

    const server = f.start();
    const comparison = (mode: "range" | "commit"): Record<string, string> =>
      mode === "commit" ? { mode, commit: head } : { mode };
    const listing = (mode: "range" | "commit") =>
      f.http.json<Changes>(server, f.request("nested", "changes", comparison(mode)));
    const diff = (mode: "range" | "commit") =>
      f.http.json<Diff>(server, f.request("nested", "diff", { ...comparison(mode), path }));
    const modes = ["range", "commit"] as const;
    for (const mode of modes) {
      expect((await listing(mode)).files).toEqual([file(path, "M", 1, 1)]);
      expect((await diff(mode)).hunks[0]?.lines.map(({ text }) => text)).toEqual(["before", body]);
    }

    const headFile = join(nested, ".git", "HEAD");
    const parkedHead = join(f.http.root, "parked-head");
    renameSync(headFile, parkedHead);
    // A plain Git invocation now resolves the valid parent, which has the same ref and objects.
    expect(f.git(nested, ["rev-parse", "--show-toplevel", "HEAD"])).toBe(`${parent}\n${head}`);
    for (const mode of modes) {
      const changes = await listing(mode);
      expect(changes).toMatchObject({ available: false, commits: [], files: [] });
      expect(changes.warnings.join(" ")).toMatch(/Git|repository|checkout/i);
      const patch = await diff(mode);
      expect(patch).toMatchObject({ available: false, hunks: [] });
      expect(patch.warnings.join(" ")).toMatch(/Git|repository|checkout/i);
      expect(JSON.stringify({ changes, patch })).not.toContain(title);
      expect(JSON.stringify(patch)).not.toContain(body);
    }

    renameSync(parkedHead, headFile);
    expect((await listing("range")).files).toEqual([file(path, "M", 1, 1)]);
    expect((await diff("commit")).hunks[0]?.lines.map(({ text }) => text)).toEqual(["before", body]);
  } finally {
    await f.close();
  }
});

test("G02 committed path verification ignores a neighboring symlink for a regular file", async () => {
  const f = changesFixture();
  try {
    const dir = f.a.path;
    const path = "docs/normal.txt";
    const link = "docs/a-escape.txt";
    f.configure(dir, ["."]);
    f.init(dir);
    writeFixtureFile(join(dir, path), "before\n");
    const base = f.commit(dir, "Base", [path]);
    writeFixtureFile(join(dir, path), "after\n");
    symlinkSync("../../outside.txt", join(dir, link));
    const head = f.commit(dir, "Change alongside symlink", [path, link]);
    f.mount("siblings", [{ repo: ".", branch: "feature", base_sha: base, head_sha: head, worktree: dir }]);

    const server = f.start();
    const diff = await f.http.json<Diff>(server, f.request("siblings", "diff", { path }));
    expect(diff).toMatchObject({ available: true, path, status: "M" });
    expect(diff.hunks[0]?.lines.map(({ text }) => text)).toEqual(["before", "after"]);
    await f.http.json(server, f.request("siblings", "diff", { path: link }), 404);
  } finally {
    await f.close();
  }
});
