import { currentVersion } from "../helpers/current-version";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  appendFileSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { digest, withHistoricalModels } from "../helpers/historical-kit";
import { snapshot } from "../helpers/ledger-snapshot";
import { kit, sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { candidateCli, childSession, parentFixture, parentSession } from "../ledger/parent-fixture";
import { httpFixture, instancePath, taskPath, writeFixtureFile } from "../ui/http-fixture";
import type { Overview, TaskDetail } from "../../ui/src/contracts";

const baseline = "ec4daceac5c4783587566cbb4afe58f34d7dfe09";
const baselineDigest = "2bc3b8e7307758f2c0ecd37c359e83fda1aa8f4c27eeffad91df059b29d3a48e";
const baselineLockDigest = "315d0a413f9c468300daef2d66d3a9aea247bce5526fd2ffbce226f2747a1f4c";
const ledgerFile = ".workbench/ledger/ledger.sqlite";
const source = sandbox();
const old = join(source.root, "v6-source");
const archive = old + ".tar";
let oldCli: string;

function extractV6(target: string, tar: string) {
  if (digest(tar) !== baselineDigest)
    throw new Error("C06 v6 archive SHA-256 mismatch; expected " + baselineDigest);
  source.ok(["tar", "-xf", tar, "-C", target]);
}

/** The production CLI has only leaf packages. Verify its full locked closure before sharing the install. */
function cliLock(root: string) {
  type DependencyRoots = {
    dependencies: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as DependencyRoots;
  const lock = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8")) as {
    lockfileVersion: number;
    workspaces: Record<string, DependencyRoots>;
    packages: Record<string, [string, string, Record<string, unknown>, string]>;
  };
  expect(lock.lockfileVersion).toBe(2);
  expect(Object.keys(lock.workspaces)).toEqual([""]);
  const workspace = lock.workspaces[""];
  expect(workspace.dependencies).toEqual(manifest.dependencies);
  for (const roots of [manifest, workspace]) {
    expect(roots.optionalDependencies ?? {}).toEqual({});
    expect(roots.peerDependencies ?? {}).toEqual({});
  }
  const records = Object.keys(manifest.dependencies)
    .sort()
    .map((name) => {
      const record = lock.packages[name];
      expect(record, `C06 locked package ${name}`).toHaveLength(4);
      const [, , metadata, integrity] = record;
      expect(integrity).toMatch(/^sha512-/);
      for (const field of [
        "dependencies",
        "optionalDependencies",
        "peerDependencies",
        "bundleDependencies",
        "bundledDependencies",
      ])
        expect(metadata[field] ?? {}, `C06 locked package ${name}: ${field}`).toEqual({});
      return [name, record];
    });
  return { dependencies: manifest.dependencies, records };
}

beforeAll(() => {
  mkdirSync(old);
  const supplied = process.env.FORGE_V6_TEST_ARCHIVE;
  if (supplied !== undefined) copyFileSync(supplied, archive);
  else {
    const result = source.run([
      "git",
      "-C",
      kit,
      "--no-replace-objects",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "tar.umask=0002",
      "archive",
      "--format=tar",
      "--output",
      archive,
      baseline,
    ]);
    if (result.code !== 0)
      throw new Error(
        "C06 requires Git commit " +
          baseline +
          " or its verified tar via FORGE_V6_TEST_ARCHIVE. " +
          result.err,
      );
  }
  extractV6(old, archive);
  expect(digest(join(old, "bun.lock"))).toBe(baselineLockDigest);
  expect(cliLock(old)).toEqual(cliLock(kit));
  symlinkSync(join(kit, "node_modules"), join(old, "node_modules"));
  source.ok(["bun", "scripts/build.ts", "dist", "--cli-only"], old);
  oldCli = join(old, "dist/cli.js");
}, 60_000);
afterAll(() => source.cleanup());

test("C06 rejects a changed historical archive before extraction", () => {
  const changed = join(source.root, "changed.tar");
  const target = join(source.root, "changed-source");
  copyFileSync(archive, changed);
  appendFileSync(changed, "Changed fixture");
  mkdirSync(target);
  expect(() => extractV6(target, changed)).toThrow("C06 v6 archive SHA-256 mismatch");
  expect(readdirSync(target)).toEqual([]);
});

function sql(path: string, statement: string, readonly = true) {
  const db = new Database(path, { readonly });
  try {
    return readonly ? db.query(statement).all() : db.run(statement);
  } finally {
    db.close();
  }
}

function version(path: string) {
  return sql(path, "PRAGMA user_version");
}

function oldLedger() {
  const f = parentFixture();
  try {
    const a = f.repo("app");
    const parentBranch = "feature/parent";
    a.git("branch", parentBranch, a.base);
    const head = a.commit(parentBranch, "parent-progress");
    const invokeOld = (...args: string[]) =>
      withHistoricalModels(f.s.env, old, () => success(f.invoke(oldCli, parentSession, args, a.dir)));
    const oldLedger = (...args: string[]) => invokeOld("ledger", ...args);
    oldLedger(
      "open",
      "--id",
      "parent",
      "--title",
      "Historic parent",
      "--endpoint",
      "local",
      "--depth",
      "targeted",
      "--repo",
      "app",
      "--branch",
      parentBranch,
      "--base",
      a.base,
      "--head",
      head,
    );
    oldLedger("open", "--id", "other-root", "--title", "Second historic root", "--endpoint", "local");
    f.s.privateFile(
      ".workbench/specs/parent/scope.md",
      "Migration keeps this frozen contract.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    oldLedger("freeze", "parent", "--lock-tests", "contract.ts");
    const report = f.s.privateFile(".workbench/runs/parent/quality.md", "Reviewed the old ledger fixture.\n");
    oldLedger(
      "review-record",
      "parent",
      "--repo",
      "app",
      "--branch",
      parentBranch,
      "--base",
      a.base,
      "--head",
      head,
      "--role",
      "quality",
      "--status",
      "pass",
      "--summary",
      "Reviewed fixture",
      "--report",
      report,
      "--session-id",
      "fixture-v6-reviewer",
    );
    expect(invokeOld("verify", "--task", "parent", "--repo", "app", "--mode", "all")).toMatchObject({
      ok: true,
      head,
      results: [{ exit_code: 0 }],
    });
    const verified = oldLedger("verify", "--json");
    expect(verified).toMatchObject({ ok: true, checked_tasks: 2, errors: [] });
    const path = join(f.s.work, ledgerFile);
    expect(version(path)).toEqual([{ user_version: 6 }]);
    return { ...f, old: oldLedger, path, verified, before: snapshot(f.s.work) };
  } catch (error) {
    f.s.cleanup();
    throw error;
  }
}

function checkMigration(f: ReturnType<typeof oldLedger>) {
  expect(f.ledger(parentSession, "verify", "--json")).toEqual(f.verified);
  expect(version(f.path)).toEqual([{ user_version: 9 }]);
  expect(
    sql(f.path, "SELECT name,type,\"notnull\" FROM pragma_table_info('tasks') WHERE name='parent_task_id'"),
  ).toEqual([{ name: "parent_task_id", type: "TEXT", notnull: 0 }]);
  expect(sql(f.path, 'SELECT "from","table","to" FROM pragma_foreign_key_list(\'tasks\')')).toContainEqual({
    from: "parent_task_id",
    table: "tasks",
    to: "task_id",
  });
  expect(sql(f.path, "SELECT name FROM pragma_index_info('idx_tasks_parent') ORDER BY seqno")).toEqual([
    { name: "parent_task_id" },
  ]);
  expect(sql(f.path, "SELECT task_id,parent_task_id FROM tasks ORDER BY task_id")).toEqual([
    { task_id: "other-root", parent_task_id: null },
    { task_id: "parent", parent_task_id: null },
  ]);
  expect(snapshot(f.s.work, f.before.schema)).toEqual(f.before);
  const upgraded = snapshot(f.s.work);
  expect(f.ledger(parentSession, "verify", "--json")).toEqual(f.verified);
  expect(snapshot(f.s.work)).toEqual(upgraded);
}

test("T01 v6 ledger migration preserves historical rows and hashes and binds new parent IDs into the chain", () => {
  const f = oldLedger();
  try {
    checkMigration(f);
    f.open(childSession, "child", "local", "--parent", "parent");
    const child = f.status("child");
    expect(child.task.parent_task_id).toBe("parent");
    expect(JSON.parse(child.events[0].payload_json).parent_task_id).toBe("parent");
    expect(sql(f.path, "SELECT parent_task_id FROM tasks WHERE task_id='child'")).toEqual([
      { parent_task_id: "parent" },
    ]);
    expect(f.ledger(parentSession, "verify", "--task", "child", "--json")).toMatchObject({ ok: true });
    const stored = sql(
      f.path,
      "SELECT entry_hash FROM events WHERE task_id='child' AND event_type='TASK_OPENED'",
    );
    sql(
      f.path,
      `DROP TRIGGER trg_events_no_update;
      UPDATE events SET payload_json=json_set(payload_json,'$.parent_task_id','other-root')
      WHERE task_id='child' AND event_type='TASK_OPENED'`,
      false,
    );
    expect(
      sql(f.path, "SELECT entry_hash FROM events WHERE task_id='child' AND event_type='TASK_OPENED'"),
    ).toEqual(stored);
    refusal(f.call(parentSession, "verify", "--task", "child", "--json"), /child.*entry_hash.*tampered/i);
  } finally {
    f.s.cleanup();
  }
}, 60_000);

test("T02 foreign key failure rolls back the v6 migration and permits retry", () => {
  const f = oldLedger();
  try {
    sql(
      f.path,
      `INSERT INTO task_blockers(task_id,blocker_id,status,summary,opened_at)
      VALUES ('absent-root','orphan','OPEN','fault fixture','2026-01-01')`,
      false,
    );
    const before = sql(f.path, "SELECT * FROM sqlite_schema ORDER BY type,name");
    const orphan = sql(f.path, "SELECT * FROM task_blockers ORDER BY task_id,blocker_id");
    const foreignKeys = sql(f.path, "PRAGMA foreign_key_check");
    expect(foreignKeys).toHaveLength(1);
    refusal(f.call(parentSession, "verify", "--json"), /foreign_key_check|foreign key/i);
    expect(version(f.path)).toEqual([{ user_version: 6 }]);
    expect(sql(f.path, "SELECT * FROM sqlite_schema ORDER BY type,name")).toEqual(before);
    expect(sql(f.path, "SELECT * FROM task_blockers ORDER BY task_id,blocker_id")).toEqual(orphan);
    expect(sql(f.path, "PRAGMA foreign_key_check")).toEqual(foreignKeys);
    expect(sql(f.path, "SELECT name FROM pragma_table_info('tasks') WHERE name='parent_task_id'")).toEqual(
      [],
    );
    expect(sql(f.path, "SELECT name FROM pragma_index_list('tasks') WHERE name='idx_tasks_parent'")).toEqual(
      [],
    );
    expect(f.old("verify", "--json")).toEqual(f.verified);
    sql(f.path, "DELETE FROM task_blockers WHERE task_id='absent-root'", false);
    expect(snapshot(f.s.work)).toEqual(f.before);
    checkMigration(f);
  } finally {
    f.s.cleanup();
  }
}, 60_000);

function disk(path: string) {
  return {
    bytes: readFileSync(path),
    mtime: statSync(path, { bigint: true }).mtimeNs,
    directory: readdirSync(dirname(path)).sort(),
    version: version(path),
  };
}

test("T15 Observatory reads v6, v7 and v8 files without changing bytes, mtime or ledger directory", async () => {
  const f = oldLedger();
  const http = httpFixture();
  try {
    const v6 = http.workspace("v6", { missing: true });
    const v7 = http.workspace("v7", { missing: true });
    const v8 = http.workspace("v8", { missing: true });
    // A standalone copy uses a checkpointed rollback journal mode and no external sidecars.
    expect(sql(f.path, "SELECT count(*) AS total FROM tasks")).toEqual([{ total: 2 }]);
    sql(f.path, "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE", false);
    writeFixtureFile(v6.dbPath, readFileSync(f.path));
    success(f.invoke(candidateCli, parentSession, ["ledger", "verify", "--json"]));
    f.open(childSession, "child", "local", "--parent", "parent");
    expect(sql(f.path, "SELECT count(*) AS total FROM tasks")).toEqual([{ total: 3 }]);
    sql(f.path, "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE", false);
    writeFixtureFile(v7.dbPath, readFileSync(f.path));
    writeFixtureFile(v8.dbPath, readFileSync(f.path));
    // The copied data came from real transactions. Restore the original v8 task constraint
    // before projecting the older additive v7 schema.
    const original = new Database(":memory:");
    original.run(readFileSync(join(import.meta.dir, "../fixtures/ledger-v8.sql"), "utf8"));
    const oldTasks = original
      .query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='tasks'")
      .get()!.sql;
    original.close();
    for (const copy of [v7, v8]) {
      sql(
        copy.dbPath,
        "PRAGMA foreign_keys=OFF; BEGIN; " +
          oldTasks.replace("CREATE TABLE tasks", "CREATE TABLE tasks_v8") +
          "; " +
          "INSERT INTO tasks_v8 SELECT * FROM tasks; DROP TABLE tasks; ALTER TABLE tasks_v8 RENAME TO tasks; " +
          "CREATE INDEX idx_tasks_parent ON tasks(parent_task_id); PRAGMA user_version=8; COMMIT",
        false,
      );
    }
    sql(v7.dbPath, "DROP TABLE break_glass_commands; DROP TABLE break_glass; PRAGMA user_version=7", false);
    const corrupt = http.workspace("corrupt", { missing: true });
    const unknown = http.workspace("unknown", { missing: true });
    const protectedDb = http.workspace("protected", { missing: true });
    writeFixtureFile(corrupt.dbPath, "corrupt database");
    writeFixtureFile(unknown.dbPath, readFileSync(v6.dbPath));
    sql(unknown.dbPath, "PRAGMA user_version=100", false);
    mkdirSync(dirname(protectedDb.dbPath), { recursive: true });
    symlinkSync(v6.dbPath, protectedDb.dbPath);
    http.registry();
    const server = http.start();
    const versions = [v6, v7, v8];
    const before = versions.map(({ dbPath }) => disk(dbPath));
    expect(before.map((state) => state.version)).toEqual([6, 7, 8].map((user_version) => [{ user_version }]));
    for (const id of ["v6", "v7", "v8"]) {
      const taskId = id === "v6" ? "parent" : "child";
      const parentId = id === "v6" ? null : "parent";
      const detail = await http.json<TaskDetail>(server, taskPath(id, taskId));
      const overview = await http.json<Overview>(server, instancePath(id) + "/overview");
      expect(detail.task).toMatchObject({ task_id: taskId, parent_task_id: parentId });
      expect(overview.active_tasks).toContainEqual(
        expect.objectContaining({ task_id: taskId, parent_task_id: parentId }),
      );
    }
    for (const [id, code] of [
      ["corrupt", "ledger_unavailable"],
      ["unknown", "ledger_incompatible"],
      ["protected", "ledger_unavailable"],
    ]) {
      for (const route of [instancePath(id) + "/overview", taskPath(id, "parent")]) {
        expect(await http.json<{ error: unknown }>(server, route, 503)).toMatchObject({
          error: { code, retryable: true },
        });
      }
    }
    expect(versions.map(({ dbPath }) => disk(dbPath))).toEqual(before);
  } finally {
    await http.close();
    f.s.cleanup();
  }
}, 60_000);

test("T16 an isolated lockfile install builds only the managed CLI and stamps the installation version", () => {
  const f = sandbox();
  try {
    const release = join(f.root, "candidate");
    mkdirSync(release);
    for (const part of [
      "bin",
      "bun.lock",
      "core",
      "kit.toml",
      "package.json",
      "scripts",
      "src",
      "templates",
      "ui",
    ]) {
      cpSync(join(kit, part), join(release, part), {
        recursive: true,
        filter: (path) => !/(?:^|\/)(?:node_modules|dist)(?:\/|$)/.test(path),
      });
    }
    f.env.BUN_INSTALL_CACHE_DIR =
      process.env.BUN_INSTALL_CACHE_DIR || join(process.env.HOME!, ".bun/install/cache");
    f.ok(["bun", "install", "--offline", "--frozen-lockfile"], release);
    const { version } = JSON.parse(readFileSync(join(release, "package.json"), "utf8"));
    expect(version).toBe(currentVersion);
    expect(Bun.TOML.parse(readFileSync(join(release, "kit.toml"), "utf8"))).toMatchObject({
      kit: { version },
      managed: { bin_bundles: ["cli.js"] },
    });
    f.ok(["bun", "scripts/build.ts", "dist", "--cli-only"], release);
    expect(readdirSync(join(release, "dist"))).toEqual(["cli.js"]);
    const cli = join(release, "dist/cli.js");
    const built = readFileSync(cli, "utf8");
    expect(built).not.toContain("Forge UI listening on");
    expect(built).not.toContain("text/event-stream");
    expect(built).not.toContain("ledger_incompatible");
    expect(f.ok(["bun", cli, "--help"], f.work)).toContain("forge ledger");
    for (const entry of ["open", "absorb", "list", "show"]) {
      expect(f.ok(["bun", cli, "ledger", entry, "--help"], f.work)).toContain("Usage:");
    }
    expect(readdirSync(f.work)).toEqual([]);
    f.ok(["bun", cli, "init", f.work, "--no-ui-register"], release);
    expect(JSON.parse(f.read(".workbench/kit-lock.json"))).toMatchObject({ kit_version: version });
    const forge = (...args: string[]) => success(f.run([f.forge, "ledger", ...args]));
    forge("open", "--id", "single-layer", "--title", "Single-layer workflow", "--endpoint", "investigation");
    expect(forge("status", "--task", "single-layer", "--json").task).toMatchObject({
      parent_task_id: null,
      children: [],
    });
    expect(forge("close", "single-layer", "--no-archive").task.status).toBe("CLOSED");
    expect(forge("verify", "--json").ok).toBe(true);

    // Follow the Book's upgrade procedure with an installed old workspace first on PATH.
    const workspace = join(f.root, "upgrade-workspace");
    mkdirSync(workspace);
    f.ok(["bun", oldCli, "init", workspace, "--no-ui-register"], old);
    const oldVersion = JSON.parse(readFileSync(join(old, "package.json"), "utf8")).version;
    const managed = join(workspace, ".workbench/bin/forge");
    const lock = join(workspace, ".workbench/kit-lock.json");
    expect(f.ok([managed, "--help"], workspace)).toContain("forge ledger");
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
      kit_version: oldVersion,
      kit_root: realpathSync(old),
    });
    f.env.PATH = `${dirname(managed)}:${f.env.PATH}`;
    f.env.FORGE_KIT_ROOT = old;
    renameSync(join(release, "src"), join(release, "source"));
    const installed = join(release, "bin/forge");
    expect(f.ok(["env", "-u", "FORGE_KIT_ROOT", installed, "--version"], workspace).trim()).toBe(version);
    f.ok(["env", "-u", "FORGE_KIT_ROOT", installed, "sync", workspace, "--no-ui-register"], workspace);
    expect(f.ok([managed, "--version"], workspace).trim()).toBe(version);
    expect(JSON.parse(readFileSync(lock, "utf8"))).toMatchObject({
      kit_version: version,
      kit_root: realpathSync(release),
    });

    // The README in the verified v6 fixture also matches the last revision before the docs rewrite.
    expect(digest(join(old, "README.md"))).toBe(
      "953aa248a9027475426031bc3efdb39a57ddf73d6c4a5ccdca652f55f4dbb5cb",
    );

    // Removing the approved additions must recover the README from 10921ac byte for byte.
    const preRewrite = join(kit, "tests/fixtures/readme-81a3f2e.md");
    expect(digest(preRewrite)).toBe("eda42105c096141fee6bfb930a8d024e8af73c9ca3006a7310693f447360cbc5");
    let readme = readFileSync(preRewrite, "utf8");
    const approvedAdditions = [
      [
        "首次初始化会安装 Codex 配置和工作约定，建议先用独立的示例仓体验。\n",
        "完整构建需要 `mdbook` 和 `mdbook-mermaid`。构建脚本从 PATH、`$CARGO_HOME/bin` 和 `~/.cargo/bin` 查找这两项工具。\n",
      ],
      [
        "打开 [本机 Observatory](http://127.0.0.1:4318/)。新实例可以没有任务。\n",
        "完整发行包将设计与架构档案放在 `dist/docs/`。启动 `forge ui serve` 后，点击顶栏「文档」或直接打开\n" +
          "[本机文档](http://127.0.0.1:4318/docs/)，即可离线浏览。运行时只需发行包中的编译产物。\n",
      ],
    ] as const;
    for (const [context, addition] of approvedAdditions) {
      const inserted = context + addition;
      expect(readme).toContain(inserted);
      readme = readme.replace(inserted, context);
    }
    expect(new Bun.CryptoHasher("sha256").update(readme).digest("hex")).toBe(
      "6f068bff3e00a08281c805226a49fda1eef4113880e5e4a6b86b7ac7085d74f8",
    );
  } finally {
    f.cleanup();
  }
}, 60_000);
