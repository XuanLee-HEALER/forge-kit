import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, statSync, symlinkSync, watch } from "node:fs";
import { join } from "node:path";
import { appendEventInTx, withImmediateTx } from "../../src/ledger/base/transactions";
import {
  type Changes,
  changesFixture,
  type Diff,
  file,
  fingerprints,
  gitGraph,
  gitProbes,
} from "./changes-fixture";
import { instancePath, taskPath, writeFixtureFile } from "./http-fixture";

const marker = "SYNTHETIC_GIT_SECRET_73FE";

test("G01 selects the recorded trees and returns exact change metadata and single-file hunks", async () => {
  const f = changesFixture();
  try {
    const g = gitGraph(f);
    f.mount("range", [g.main, g.other]);
    f.mount("empty", []);
    f.git(g.dir, ["branch", "active-no-head", g.first]);
    f.mount("active", [{ ...g.main, branch: "active-no-head", head_sha: null }]);
    f.git(g.dir, ["branch", "archived-no-head", g.head]);
    f.mount("archived", [{ ...g.main, branch: "archived-no-head", head_sha: null }]);
    f.ledger.closeTask({
      task_id: "archived",
      forceIncomplete: true,
      forceReason: "Fixture",
      archive: false,
    });
    // Keep a valid frozen snapshot whose exact path is independent of its current glob patterns.
    writeFixtureFile(
      join(g.dir, ".workbench/specs/range/scope.md"),
      "Fixture scope\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    const frozen = f.ledger.freezeSpec({
      task_id: "range",
      locked_test_globs: ["shared.txt", "auth/*.txt", "migration/*.txt"],
    }).spec;
    expect(frozen.locked_test_files["./shared.txt"]).toBeDefined();
    withImmediateTx(f.ledger.db, () =>
      appendEventInTx(f.ledger.db, {
        task_id: "range",
        event_type: "SPEC_FROZEN",
        actor: "tool",
        payload: {
          locked_test_revisions: { ".": [g.head], app: [g.other.head_sha] },
          locked_test_files: frozen.locked_test_files,
          locked_test_globs: ["auth/*.txt", "migration/*.txt"],
        },
      }),
    );
    // The checkout's current HEAD differs from the recorded range end.
    f.git(g.dir, ["switch", "--detach", g.outside]);

    const server = f.start();
    const listing = (task: string, query = {}) =>
      f.http.json<Changes>(server, f.request(task, "changes", query));
    const diff = (query: Record<string, string>) =>
      f.http.json<Diff>(server, f.request("range", "diff", query));
    const result = await listing("range");
    expect(result).toMatchObject({
      available: true,
      task_id: "range",
      repos: [
        { repo: ".", branch: "feature" },
        { repo: "app", branch: "feature" },
      ],
      selected: {
        repo: ".",
        branch: "feature",
        base_sha: g.base,
        head_sha: g.head,
        mode: "range",
        commit: null,
        working_available: false,
        working_unavailable_reason: expect.any(String),
      },
      totals: { files: 8, added: 5, deleted: 3 },
    });
    const ordered = (entries: Changes["files"]) => [...entries].sort((a, b) => a.path.localeCompare(b.path));
    expect(ordered(result.files)).toEqual(
      ordered([
        file("added.txt", "A", 2, 0),
        file("binary.dat", "A", null, null, { binary: true }),
        file("deleted.txt", "D", 0, 1),
        file("merged.txt", "A", 1, 0),
        file("migration/renamed.txt", "R", 0, 0, {
          old_path: "plain.txt",
          restricted_path: true,
          locked_test: true,
        }),
        file("moved.txt", "R", 0, 0, {
          old_path: "auth/renamed.txt",
          restricted_path: true,
          locked_test: true,
        }),
        file("shared.txt", "M", 1, 1, { locked_test: true }),
        file("type.txt", "T", 1, 1),
      ]),
    );
    expect(result.commits.sort((a, b) => a.sha.localeCompare(b.sha))).toEqual(
      [
        { sha: g.head, title: "Merge" },
        { sha: g.root, title: "Independent root" },
        { sha: g.second, title: "Second" },
        { sha: g.first, title: "First" },
      ].sort((a, b) => a.sha.localeCompare(b.sha)),
    );
    expect(JSON.stringify(result)).not.toMatch(/"hunks"|"raw_patch"|from merge/);
    expect(f.calls().some((argv) => argv.includes("--numstat"))).toBe(true);
    expect(f.calls().some((argv) => argv.includes("--name-status"))).toBe(true);
    expect(f.patches()).toBe(0);

    expect((await listing("range", { repo: "." })).files).toEqual(result.files);
    expect(await listing("range", { repo: "app" })).toMatchObject({
      selected: { repo: "app", base_sha: g.other.base_sha, head_sha: g.other.head_sha },
      files: [file("shared.txt", "M", 1, 1, { locked_test: true })],
    });
    expect(await listing("empty")).toMatchObject({ repos: [], selected: null, files: [] });
    f.git(g.dir, ["switch", "active-no-head"]);
    expect(await listing("active")).toMatchObject({
      available: true,
      selected: { head_sha: g.first, mode: "range", commit: null },
      files: [file("shared.txt", "M", 1, 1)],
    });
    f.git(g.dir, ["switch", "archived-no-head"]);
    const archived = await listing("archived");
    expect(archived.available).toBe(false);
    expect(archived.warnings.join(" ")).toMatch(/version|head|commit/i);

    const merge = await listing("range", { mode: "commit", commit: g.head });
    expect(merge.selected).toMatchObject({ commit: g.head, mode: "commit" });
    expect(merge.files).toEqual([file("merged.txt", "A", 1, 0)]);
    expect((await diff({ mode: "commit", commit: g.head, path: "merged.txt" })).hunks).toEqual([
      {
        old_start: 0,
        old_count: 0,
        new_start: 1,
        new_count: 1,
        lines: [{ type: "add", old_line: null, new_line: 1, text: "from merge" }],
      },
    ]);
    const root = await listing("range", { mode: "commit", commit: g.root });
    expect(root.selected).toMatchObject({ commit: g.root, mode: "commit" });
    expect(root.files).toEqual([file("side.txt", "A", 1, 0)]);
    expect((await diff({ mode: "commit", commit: g.root, path: "side.txt" })).hunks[0]?.lines).toEqual([
      { type: "add", old_line: null, new_line: 1, text: "side root" },
    ]);
    const patch = await diff({ repo: ".", path: "shared.txt" });
    expect(patch).toMatchObject({
      available: true,
      repo: ".",
      mode: "range",
      base_sha: g.base,
      head_sha: g.head,
      commit: null,
      path: "shared.txt",
      old_path: null,
      status: "M",
      binary: false,
      truncated: false,
      added: 1,
      deleted: 1,
      hunks: [
        {
          old_start: 1,
          old_count: 3,
          new_start: 1,
          new_count: 3,
          lines: [
            { type: "context", old_line: 1, new_line: 1, text: "keep" },
            { type: "delete", old_line: 2, new_line: null, text: "before" },
            { type: "add", old_line: null, new_line: 2, text: "after" },
            { type: "context", old_line: 3, new_line: 3, text: "last" },
          ],
        },
      ],
    });
    expect(JSON.stringify(patch)).not.toMatch(/merged\.txt|from merge|side\.txt|side root|renamed\.txt/);
    const appDiff = await diff({ repo: "app", path: "shared.txt" });
    expect(appDiff.hunks[0].lines.map(({ text }) => text)).toEqual([
      "second repo before",
      "second repo after",
    ]);
  } finally {
    await f.close();
  }
}, 25_000);

test("G02 rejects unauthorized inputs before work and keeps Git, ledger, archives and configuration read-only", async () => {
  const f = changesFixture();
  try {
    const g = gitGraph(f);
    f.mount("authorized", [g.main, g.other]);
    f.git(g.dir, ["branch", "limited", g.head]);
    f.mount("limited", [{ ...g.main, branch: "limited" }]);
    f.mount("other-instance", [], f.b);
    // A separate attachment uses a real, changed symlink whose target is outside the repository.
    const privatePath = join(f.http.root, "API_TOKEN=" + marker);
    writeFixtureFile(privatePath, marker);
    symlinkSync(privatePath, join(g.app, "escaped-link"));
    const linkHead = f.commit(g.app, "Link", ["escaped-link"]);
    f.git(g.app, ["branch", "link", linkHead]);
    f.mount("link", [{ ...g.other, branch: "link", head_sha: linkHead }]);
    writeFixtureFile(join(f.a.path, ".workbench/audit/authorized/summary.json"), "{}");
    const probe = gitProbes(f, g.app);
    const protectedState = () => fingerprints(f.a.path, f.b.path, f.http.registryPath, privatePath);
    const gitDir = join(g.app, ".git");
    const gitDirectoryState = () => {
      const { ino, mtimeNs, ctimeNs } = statSync(gitDir, { bigint: true });
      return { ino, mtimeNs, ctimeNs };
    };
    const gitDirectoryBefore = gitDirectoryState();
    let touchedLock = false;
    const watcher = watch(gitDir, (_, path) => {
      // macOS may deliver queued events from fixture initialization after watch starts.
      if (path?.toString() === "index.lock") {
        const { ino, mtimeNs, ctimeNs } = gitDirectoryState();
        if (
          ino !== gitDirectoryBefore.ino ||
          mtimeNs !== gitDirectoryBefore.mtimeNs ||
          ctimeNs !== gitDirectoryBefore.ctimeNs
        ) {
          touchedLock = true;
        }
      }
    });
    try {
      const server = f.start();
      const protectedBefore = protectedState();
      const endpoints = [
        ["changes", {}],
        ["diff", { path: "shared.txt", repo: "app" }],
      ] as const;
      const routes = [
        ...endpoints.map(([name, params]) => f.request("authorized", name, params)),
        instancePath("alpha") + "/cost",
        taskPath("alpha", "authorized") + "/cost",
      ];
      for (const path of routes) {
        expect((await f.http.exchange(server, path)).status, path).toBe(200);
        const beforeRejected = f.calls().length;
        for (const method of ["POST", "HEAD", "OPTIONS"]) {
          const denied = await f.http.exchange(server, path, { method });
          expect(denied.status).toBe(405);
          expect(denied.headers.allow).toBe("GET");
        }
        expect((await f.http.exchange(server, path, { origin: "https://foreign.invalid" })).status).toBe(403);
        expect((await f.http.exchange(server, path.replace("/alpha/", "/unknown/"))).status).toBe(404);
        if (path.includes("/tasks/"))
          expect((await f.http.exchange(server, path.replace("/authorized/", "/unknown/"))).status).toBe(404);
        expect(f.calls().length).toBe(beforeRejected);
      }
      async function denied(url: string, expected: number[]) {
        const response = await f.http.exchange(server, url);
        expect(expected, response.body).toContain(response.status);
        expect(response.body).not.toContain(marker);
        expect(response.body).not.toContain(f.http.root);
      }
      for (const [endpoint, params] of endpoints) {
        const invalidQueries: Record<string, string>[] = [
          { mode: "API_TOKEN=" + marker },
          { repo: "app/" },
          { repo: "./app" },
          { repo: privatePath },
          { mode: "commit" },
          { mode: "commit", commit: g.base },
          { mode: "commit", commit: g.outside },
          { mode: "commit", commit: g.head.slice(0, 12) },
          { mode: "commit", commit: g.head + "^" },
          { mode: "range", commit: g.head },
          { base: g.base },
          { head_sha: g.head },
          { branch: "feature" },
          { worktree: privatePath },
        ];
        for (const query of invalidQueries)
          await denied(f.request("authorized", endpoint, { ...params, ...query }), [400]);
        await denied(f.request("limited", endpoint, { ...params, repo: "app" }), [400, 404]);
      }
      await denied(f.request("authorized", "diff"), [400]);
      for (const path of [
        "stable.txt",
        privatePath,
        "../API_TOKEN=" + marker,
        "*",
        ":(glob)*",
        "./shared.txt",
      ])
        await denied(f.request("authorized", "diff", { path }), [400, 404]);
      await denied(f.request("link", "diff", { path: "escaped-link" }), [400, 404]);
      await denied(f.request("authorized", "diff", { path: "shared.txt", repo: "app" }, "bravo"), [404]);
      await denied(
        f.request("other-instance", "diff", { path: "shared.txt", repo: "app" }, "bravo"),
        [400, 404],
      );

      expect(f.calls().length).toBeGreaterThan(0);
      for (const [optionalLocks, lazyFetch, protocols, ...argv] of f.calls()) {
        expect([optionalLocks, lazyFetch, protocols], argv.join(" ")).toEqual(["0", "1", ""]);
        expect(argv).toContain("--no-optional-locks");
        expect(argv).toContain("core.hooksPath=/dev/null");
        expect(argv).toContain("protocol.allow=never");
      }
      expect(existsSync(probe)).toBe(false);
      expect(touchedLock).toBe(false);
      expect(protectedState()).toEqual(protectedBefore);
      f.ledger.db.query("DELETE FROM task_repos WHERE task_id = ? AND repo = ?").run("authorized", "app");
      await denied(f.request("authorized", "diff", { path: "shared.txt", repo: "app" }), [400, 404]);
      // Creating and removing an ephemeral lock changes directory metadata even if no event arrives.
      expect(gitDirectoryState()).toEqual(gitDirectoryBefore);
    } finally {
      watcher.close();
    }
  } finally {
    await f.close();
  }
}, 25_000);

test("G03 refreshes the working tree from HEAD and recovers after branch, checkout and object loss", async () => {
  const f = changesFixture();
  try {
    const g = gitGraph(f);
    f.mount("working", [g.other]);
    const appPath = join(g.app, "shared.txt");
    writeFixtureFile(appPath, "second repo after\nstaged\n");
    f.git(g.app, ["add", "--", "shared.txt"]);
    writeFixtureFile(appPath, "second repo changed\nstaged\nunstaged\n");
    writeFixtureFile(join(g.app, "untracked.txt"), "excluded\n");
    const server = f.start();
    const listing = (mode = "working") =>
      f.http.json<Changes>(server, f.request("working", "changes", { mode }));
    const diff = (mode = "working") =>
      f.http.json<Diff>(server, f.request("working", "diff", { mode, path: "shared.txt" }));
    expect(await listing()).toMatchObject({
      available: true,
      selected: {
        mode: "working",
        head_sha: g.other.head_sha,
        commit: null,
        working_available: true,
        working_unavailable_reason: null,
      },
      files: [file("shared.txt", "M", 3, 1)],
      totals: { files: 1, added: 3, deleted: 1 },
    });
    expect((await diff()).hunks[0]?.lines).toEqual([
      { type: "delete", old_line: 1, new_line: null, text: "second repo after" },
      { type: "add", old_line: null, new_line: 1, text: "second repo changed" },
      { type: "add", old_line: null, new_line: 2, text: "staged" },
      { type: "add", old_line: null, new_line: 3, text: "unstaged" },
    ]);
    const beforeRefresh = f.patches();
    writeFixtureFile(appPath, "second repo after\nlatest\n");
    expect((await listing()).files).toEqual([file("shared.txt", "M", 1, 0)]);
    expect((await diff()).hunks[0]?.lines).toEqual([
      { type: "context", old_line: 1, new_line: 1, text: "second repo after" },
      { type: "add", old_line: null, new_line: 2, text: "latest" },
    ]);
    expect(f.patches()).toBeGreaterThan(beforeRefresh);
    writeFixtureFile(appPath, "second repo after\n");
    expect(await listing()).toMatchObject({
      available: true,
      files: [],
      totals: { files: 0, added: 0, deleted: 0 },
    });
    writeFixtureFile(appPath, "second repo after\nlatest\n");

    f.git(g.app, ["branch", "wrong", g.other.head_sha]);
    f.git(g.app, ["symbolic-ref", "HEAD", "refs/heads/wrong"]);
    const wrongBranch = await listing();
    expect(wrongBranch.available).toBe(false);
    expect(wrongBranch.selected).toMatchObject({
      working_available: false,
      working_unavailable_reason: expect.stringMatching(/branch/i),
    });
    expect(wrongBranch.warnings.length).toBeGreaterThan(0);
    expect((await diff()).available).toBe(false);
    // The immutable range still succeeds when only the working branch is wrong.
    expect((await listing("range")).available).toBe(true);
    f.git(g.app, ["symbolic-ref", "HEAD", "refs/heads/feature"]);
    expect((await listing()).files).toEqual([file("shared.txt", "M", 1, 0)]);

    const parked = join(f.http.root, "parked-checkout");
    renameSync(g.app, parked);
    const unavailable = await listing("range");
    expect(unavailable.available).toBe(false);
    expect(unavailable.warnings.join(" ")).toMatch(/repository|checkout|worktree|Git/i);
    expect((await diff("range")).available).toBe(false);
    renameSync(parked, g.app);
    expect((await listing("range")).files).toEqual([file("shared.txt", "M", 1, 1)]);
    expect((await diff("range")).hunks[0]?.lines.map(({ text }) => text)).toEqual([
      "second repo before",
      "second repo after",
    ]);

    const probe = gitProbes(f, g.app);
    const head = g.other.head_sha;
    const object = join(g.app, ".git/objects", head.slice(0, 2), head.slice(2));
    const parkedObject = join(f.http.root, "parked-object");
    renameSync(object, parkedObject);
    const missingObject = await listing("range");
    expect(missingObject.available).toBe(false);
    expect(missingObject.warnings.join(" ")).toMatch(/object|commit|head|version|Git/i);
    expect((await diff("range")).available).toBe(false);
    f.git(g.app, ["config", "remote.origin.promisor", "true"]);
    expect((await listing("range")).available).toBe(false);
    expect(existsSync(probe)).toBe(false);
    f.git(g.app, ["config", "--unset", "remote.origin.promisor"]);
    renameSync(parkedObject, object);
    expect((await listing("range")).files).toEqual([file("shared.txt", "M", 1, 1)]);
    expect((await diff("range")).available).toBe(true);
  } finally {
    await f.close();
  }
}, 25_000);

test("SQL file marks follow instance paths, independent of suffix case and SQL action policy", async () => {
  const f = changesFixture();
  try {
    const g = gitGraph(f);
    const paths = [
      "sample.fixture.sql",
      "uppercase.fixture.SQL",
      "mixed.fixture.sQl",
      "migrations/lower.fixture.sql",
      "migrations/mixed.fixture.sQl",
      "migrations/control.txt",
      "custom/custom.fixture.SQL",
    ];
    for (const [i, path] of paths.entries()) {
      writeFixtureFile(join(g.dir, path), `-- Fixture ${i}\n`);
    }
    const head = f.commit(g.dir, "SQL classification fixtures", paths);
    f.mount("sql-marks", [{ ...g.main, base_sha: g.head, head_sha: head }]);
    const policyPath = join(g.dir, ".workbench/ship-policy.yaml");
    const template = readFileSync(join(import.meta.dir, "../../templates/ship-policy.yaml"), "utf8");
    writeFixtureFile(policyPath, template);
    const server = f.start();
    const restricted = async () => {
      const result = await f.http.json<Changes>(server, f.request("sql-marks", "changes"));
      expect(result.available).toBe(true);
      expect(result.files.map(({ path }) => path).sort()).toEqual([...paths].sort());
      return result.files
        .filter((file) => file.restricted_path)
        .map(({ path }) => path)
        .sort();
    };
    expect(await restricted()).toEqual(paths.slice(3, 6).sort());
    const custom = template + '    - "custom/**"\n';
    writeFixtureFile(policyPath, custom);
    expect(await restricted()).toEqual(paths.slice(3).sort());
    writeFixtureFile(policyPath, custom.replace(/^.*"\*\*\/migrations\/\*\*"\n/m, ""));
    expect(await restricted()).toEqual([paths[6]!]);
  } finally {
    await f.close();
  }
}, 20_000);
