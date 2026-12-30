import { expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  openSync,
  existsSync,
  lstatSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { lockFileDescriptor } from "../../src/ledger/base/publication-lock";
import { Ledger } from "../../src/ledger/ledger";
import { runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

const timeout = 120_000;

test(
  "T01 omitted policy keeps automatic and OPEN cleanup disabled",
  () => {
    withCleanupFixture(({ s, open, close, json, call, prune }) => {
      const defaults = json("instance", "show", "runs_cleanup", "--json");
      expect(defaults).toEqual(json("instance", "show", "runs_cleanup", "default", "--json"));
      expect(defaults.value).toMatchObject({
        warn_total_mb: 1024,
        min_dir_mb: 256,
        reclaimable_globs: [],
        allow_active_task_cleanup: false,
        keep_recent: 1,
        triggers: ["manual"],
      });
      const contract = s.ok([s.forge, "instance", "contract", "runs_cleanup"]);
      for (const field of ["reclaimable_globs", "allow_active_task_cleanup", "keep_recent", "triggers"]) {
        expect(contract).toContain(field);
      }
      const help = s.ok([s.forge, "ledger", "prune", "--help"]);
      for (const flag of ["--active-caches", "--heavy-runs", "--apply"]) expect(help).toContain(flag);
      open("open");
      open("closed");
      const active = s.privateFile(runs + "/open/node_modules/payload", "OPEN");
      const terminal = s.privateFile(runs + "/closed/node_modules/payload", "CLOSED");
      close("closed");
      const ordinary = s.privateFile(runs + "/closed/data", "ordinary");
      for (const args of [[], ["--apply"]]) {
        const disabled = call("ledger", "prune", "--active-caches", ...args, "--json");
        expect(disabled.code, disabled.out + disabled.err).toBe(0);
        expect(JSON.parse(disabled.out)).toMatchObject({ candidates: [], deleted: [], deleted_bytes: 0 });
        expect(disabled.out + disabled.err).toMatch(/disabled|allow_active_task_cleanup|opt.in/i);
        expect(readFileSync(active, "utf8")).toBe("OPEN");
      }
      expect(prune().candidates).toEqual([runs + "/closed/node_modules"]);
      expect(readFileSync(terminal, "utf8")).toBe("CLOSED");
      expect(prune("--apply").deleted_bytes).toBe(6);
      expect(existsSync(terminal)).toBe(false);
      expect(readFileSync(active, "utf8")).toBe("OPEN");
      expect(readFileSync(ordinary, "utf8")).toBe("ordinary");
    });
  },
  timeout,
);

test(
  "T02 invalid new policy fields reject resolution and manual deletion",
  () => {
    withCleanupFixture(({ s, configure, open, close, json, call, snapshot }) => {
      open("closed");
      close("closed");
      const sentinel = s.privateFile(runs + "/closed/node_modules/cache", "sentinel");
      const baseline = snapshot();
      const policy = {
        reclaimable_globs: ["top", "**/nested/*.bin"],
        allow_active_task_cleanup: true,
        keep_recent: 0,
        triggers: ["manual", "on_close", "before_verify", "size_threshold"],
        repos: { ".": { min_dir_mb: 4, reclaimable_globs: ["**/repo"] } },
      };
      configure({ runs_cleanup: policy }, ["."]);
      expect(json("instance", "show", "runs_cleanup", "--json").value).toMatchObject(policy);
      const invalid: unknown[] = [
        ...["[open", "", " ", "/abs", "C:/abs", "a\\b", "a/../b", 4].map((value) => ({
          reclaimable_globs: [value],
        })),
        { reclaimable_globs: "a" },
        { allow_active_task_cleanup: "true" },
        ...[-1, 1.5, "1", true].map((value) => ({ keep_recent: value })),
        { triggers: ["unknown"] },
        { triggers: "manual" },
        { triggers: [true] },
        { other_key: true },
        { repos: { ".": { other_key: true } } },
        { repos: { ".": { allow_active_task_cleanup: true } } },
        { repos: { missing: { reclaimable_globs: ["x"] } } },
      ];
      for (const runs_cleanup of invalid) {
        configure({ runs_cleanup }, ["."]);
        for (const args of [
          ["instance", "show", "runs_cleanup", "--json"],
          ["ledger", "prune", "--heavy-runs", "--apply", "--json"],
        ]) {
          const result = call(...args);
          expect(result.code, JSON.stringify({ runs_cleanup, result })).not.toBe(0);
          expect(readFileSync(sentinel, "utf8")).toBe("sentinel");
          expect(snapshot()).toEqual(baseline);
        }
      }
    });
  },
  timeout,
);

test(
  "T03 explicit active and terminal modes select distinct exact tasks and count overlapping entries once",
  () => {
    withCleanupFixture(({ s, configure, open, close, ledger, json, call, snapshot }) => {
      const policy = {
        extra_globs: ["extra"],
        reclaimable_globs: ["cache", "**/leaf", "top"],
        allow_active_task_cleanup: true,
        keep_recent: 0,
      };
      configure({ runs_cleanup: policy });
      for (const id of ["open-a", "open-b", "closed", "cancelled", "abandoned"]) {
        open(id);
        if (id === "closed") close(id);
        if (id === "cancelled") ledger("cancel", id, "--reason", "fixture");
        if (id === "abandoned") ledger("abandon", id, "--reason", "fixture", "--json");
        for (const path of ["extra", "cache/leaf", "top", "node_modules/payload", "ordinary"]) {
          s.privateFile(runs + "/" + id + "/" + path, "x");
        }
      }
      const baseline = snapshot();
      const active = (...args: string[]) => json("ledger", "prune", "--active-caches", ...args, "--json");
      const heavy = (...args: string[]) => json("ledger", "prune", "--heavy-runs", ...args, "--json");
      const paths = (ids: string[], names: string[]) =>
        ids.flatMap((id) => names.map((name) => runs + "/" + id + "/" + name)).sort();
      const activePaths = paths(["open-a", "open-b"], ["extra", "cache", "top"]);
      const heavyPaths = paths(
        ["closed", "cancelled", "abandoned"],
        ["extra", "cache", "top", "node_modules"],
      );
      expect(active().candidates.sort()).toEqual(activePaths);
      expect(heavy().candidates.sort()).toEqual(heavyPaths);
      expect(active("--task", "open-b", "--task", "open-a").candidates.sort()).toEqual(activePaths);
      expect(heavy("--task", "closed", "--task", "cancelled").candidates.sort()).toEqual(
        paths(["closed", "cancelled"], ["extra", "cache", "top", "node_modules"]),
      );
      for (const [mode, valid, wrong] of [
        ["--active-caches", "open-a", "closed"],
        ["--heavy-runs", "closed", "open-a"],
      ]) {
        for (const invalid of ["unknown", wrong]) {
          const result = call(
            "ledger",
            "prune",
            mode,
            "--task",
            valid,
            "--task",
            invalid,
            "--apply",
            "--json",
          );
          expect(result.code, result.out + result.err).not.toBe(0);
          for (const path of [...activePaths, ...heavyPaths])
            expect(existsSync(join(s.work, path))).toBe(true);
        }
      }
      for (const triggers of [[], ["on_close"]]) {
        configure({ runs_cleanup: { ...policy, triggers } });
        for (const mode of ["--active-caches", "--heavy-runs"]) {
          const disabled = call("ledger", "prune", mode, "--apply", "--json");
          expect(disabled.code).toBe(0);
          expect(JSON.parse(disabled.out)).toMatchObject({ candidates: [], deleted: [], deleted_bytes: 0 });
          expect(disabled.out + disabled.err).toMatch(/trigger|manual/i);
        }
      }
      configure({ runs_cleanup: policy });
      const applied = active("--apply");
      expect(applied.deleted.sort()).toEqual(activePaths);
      expect(applied).toMatchObject({ estimated_bytes: 6, deleted_bytes: 6, failed: [] });
      expect(applied.retained).toEqual(expect.arrayContaining(paths(["open-a", "open-b"], ["ordinary"])));
      const terminal = heavy("--apply");
      expect(terminal.deleted.sort()).toEqual(heavyPaths);
      expect(terminal).toMatchObject({ estimated_bytes: 12, deleted_bytes: 12, failed: [] });
      for (const path of [...activePaths, ...heavyPaths]) expect(existsSync(join(s.work, path))).toBe(false);
      for (const id of ["open-a", "open-b"])
        expect(s.read(runs + "/" + id + "/node_modules/payload")).toBe("x");
      expect(snapshot()).toEqual(baseline);
    });
  },
  timeout,
);

test(
  "T04 newest matching entry ranks sibling run groups independently per OPEN task",
  () => {
    withCleanupFixture(({ s, configure, open, json }) => {
      const policy = { allow_active_task_cleanup: true, reclaimable_globs: ["**/cache-*", "**/leaf"] };
      configure({ runs_cleanup: policy });
      const active = (...args: string[]) => json("ledger", "prune", "--active-caches", ...args, "--json");
      const groups = ["older", "middle", "newest"];
      for (const id of ["first", "second"]) {
        open(id);
        for (const [rank, group] of groups.entries()) {
          for (const cache of ["cache-a", "cache-b"]) {
            const path = s.privateFile(runs + "/" + id + "/" + group + "/" + cache + "/leaf", group);
            const time = new Date(1000 * (cache === "cache-a" ? 100 + rank : 50));
            utimesSync(path, time, time);
            utimesSync(join(path, ".."), time, time);
          }
          const parent = join(s.work, runs, id, group);
          utimesSync(parent, 200 - rank, 200 - rank);
        }
      }
      const expected = (names: string[]) =>
        ["first", "second"]
          .flatMap((id) =>
            names.flatMap((group) =>
              ["cache-a", "cache-b"].map((cache) => runs + "/" + id + "/" + group + "/" + cache),
            ),
          )
          .sort();
      expect(active().candidates.sort()).toEqual(expected(["older", "middle"]));
      configure({ runs_cleanup: { ...policy, keep_recent: 2 } });
      expect(active().candidates.sort()).toEqual(expected(["older"]));
      configure({ runs_cleanup: policy });
      expect(active("--apply").deleted.sort()).toEqual(expected(["older", "middle"]));
      for (const dir of expected(["newest"])) expect(s.read(dir + "/leaf")).toBe("newest");
      configure({ runs_cleanup: { ...policy, keep_recent: 0 } });
      expect(active("--apply").deleted.sort()).toEqual(expected(["newest"]));
    });
  },
  timeout,
);

test(
  "T05 broad reclaimable patterns preserve evidence in both modes",
  () => {
    withCleanupFixture(({ s, configure, open, close, json, snapshot }) => {
      configure({
        runs_cleanup: {
          allow_active_task_cleanup: true,
          keep_recent: 0,
          reclaimable_globs: ["**/*"],
          protect_globs: ["**/vault"],
        },
      });
      const saved = [
        "memory.md",
        "nested/memory.md",
        "nested/trace.log",
        "nested/handoff-a.md",
        "nested/acceptance.md",
        "nested/receipt.md",
        "nested/receipt-dir.md/payload",
        "nested/vault/content",
        "bundle/proof.json",
      ];
      for (const id of ["open", "closed"]) {
        open(id);
        for (const path of saved) s.privateFile(runs + "/" + id + "/" + path, path);
        s.privateFile(runs + "/" + id + "/removable/cache", "delete");
        const db = new Ledger(s.work);
        try {
          db.recordEvidence({
            task_id: id,
            kind: "review",
            status: "pass",
            source: "tool",
            summary: "Fixture",
            meta: { report_path: join(s.work, runs, id, "bundle/proof.json") },
          });
        } finally {
          db.closeDb();
        }
        if (id === "closed") close(id);
        s.privateFile(runs + "/" + id + "/memory.md", "memory.md");
      }
      const before = snapshot();
      for (const [mode, id] of [
        ["--active-caches", "open"],
        ["--heavy-runs", "closed"],
      ]) {
        const result = json("ledger", "prune", mode, "--apply", "--json");
        expect(result.deleted_bytes).toBe(6);
        expect(existsSync(join(s.work, runs, id, "removable/cache"))).toBe(false);
        for (const path of saved) expect(s.read(runs + "/" + id + "/" + path)).toBe(path);
      }
      expect(snapshot()).toEqual(before);
    });
  },
  timeout,
);

test(
  "T07 active reclaimable patterns never traverse matching symlinks or shared task roots",
  () => {
    withCleanupFixture(({ s, configure, open, call }) => {
      configure({
        runs_cleanup: { allow_active_task_cleanup: true, keep_recent: 0, reclaimable_globs: ["**/cache"] },
      });
      for (const id of ["regular", "alias", "Case", "case"]) open(id);
      const outside = s.privateFile("outside/cache", "outside");
      const real = s.privateFile(runs + "/regular/cache/payload", "inside");
      const alias = join(s.work, runs, "alias");
      rmSync(alias, { recursive: true, force: true });
      symlinkSync(join(s.work, "outside"), alias);
      symlinkSync(outside, join(s.work, runs, "regular", "linked-cache"));
      const link = join(s.work, runs, "regular", "nested", "cache");
      s.privateFile(runs + "/regular/nested/marker", "marker");
      symlinkSync(outside, link);
      const colliding = s.privateFile(runs + "/Case/cache/payload", "collision");
      const applied = call("ledger", "prune", "--active-caches", "--apply", "--json");
      const result = JSON.parse(applied.out);
      expect(result.deleted).toContain(runs + "/regular/cache");
      expect(existsSync(real)).toBe(false);
      expect(readFileSync(outside, "utf8")).toBe("outside");
      expect(lstatSync(alias).isSymbolicLink()).toBe(true);
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
      expect(readFileSync(colliding, "utf8")).toBe("collision");
    });
  },
  timeout,
);

test(
  "T08 on_close applies only to successfully closed task below threshold",
  () => {
    withCleanupFixture(({ s, configure, open, close, call, snapshot }) => {
      for (const id of ["closing", "terminal", "open", "default"]) {
        open(id);
        if (id === "terminal") close(id);
        s.privateFile(runs + "/" + id + "/node_modules/payload", "heavy");
        s.privateFile(runs + "/" + id + "/cache", "cache");
        s.privateFile(runs + "/" + id + "/receipt.md", "receipt");
      }
      configure({ runs_cleanup: { triggers: ["on_close"], reclaimable_globs: ["cache"] } });
      const result = call("ledger", "close", "closing", "--no-archive");
      expect(result.code, result.out + result.err).toBe(0);
      expect(JSON.parse(result.out)).toBeTruthy();
      expect(result.err + result.out).toMatch(/reclaim|cleanup/i);
      expect(result.err + result.out).toMatch(/10\s*(?:bytes?|B)\b/i);
      expect(existsSync(join(s.work, runs, "closing", "cache"))).toBe(false);
      expect(existsSync(join(s.work, runs, "closing", "node_modules"))).toBe(false);
      expect(s.read(runs + "/closing/receipt.md")).toBe("receipt");
      expect(snapshot().tasks).toContainEqual(
        expect.objectContaining({ task_id: "closing", status: "CLOSED" }),
      );
      const failed = call("ledger", "close", "terminal", "--no-archive");
      expect(failed.code).not.toBe(0);
      for (const id of ["terminal", "open"]) expect(s.read(runs + "/" + id + "/cache")).toBe("cache");
      configure({ runs_cleanup: { reclaimable_globs: ["cache"] } });
      close("default");
      expect(s.read(runs + "/default/cache")).toBe("cache");
    });
  },
  timeout,
);

test(
  "T10 manual active partial failure counts only actual successful deletions and is retryable",
  () => {
    withCleanupFixture(({ s, configure, open, json, call, snapshot }) => {
      configure({
        runs_cleanup: { allow_active_task_cleanup: true, keep_recent: 0, reclaimable_globs: ["**/cache"] },
      });
      open("active");
      const locked = runs + "/active/parent/cache";
      const free = runs + "/active/cache";
      s.privateFile(locked, "first");
      s.privateFile(free, "second");
      const baseline = snapshot();
      const parent = join(s.work, runs, "active", "parent");
      chmodSync(parent, 0o555);
      try {
        const failed = call("ledger", "prune", "--active-caches", "--apply", "--json");
        expect(failed.code, failed.out + failed.err).not.toBe(0);
        expect(JSON.parse(failed.out)).toMatchObject({
          failed: [locked],
          deleted: [free],
          estimated_bytes: 11,
          deleted_bytes: 6,
        });
        expect(s.read(locked)).toBe("first");
        expect(existsSync(join(s.work, free))).toBe(false);
        expect(snapshot()).toEqual(baseline);
      } finally {
        chmodSync(parent, 0o755);
      }
      expect(json("ledger", "prune", "--active-caches", "--apply", "--json")).toMatchObject({
        deleted: [locked],
        deleted_bytes: 5,
        failed: [],
      });
      expect(json("ledger", "prune", "--active-caches", "--apply", "--json")).toMatchObject({
        deleted: [],
        deleted_bytes: 0,
        failed: [],
      });
      expect(snapshot()).toEqual(baseline);
    });
  },
  timeout,
);

test(
  "T06 standalone live lock and foreign registered checkout each preserve their enclosing candidate",
  () => {
    withCleanupFixture(({ s, configure, open, close, json }) => {
      const repo = "repo";
      s.privateFile(repo + "/payload", "tracked");
      s.privateFile(".workbench/repos/" + repo + ".md", "# fixture\n");
      const dir = join(s.work, repo);
      s.git(dir, "init", "-b", "main");
      s.git(dir, "add", "payload");
      s.git(
        dir,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      );
      configure(
        {
          runs_cleanup: { allow_active_task_cleanup: true, keep_recent: 0, reclaimable_globs: ["**/cache"] },
        },
        [repo],
      );
      open("victim");
      close("victim");
      open("locks");
      close("locks");
      const mounted = join(s.work, runs, "victim", "cache");
      s.git(dir, "worktree", "add", "-b", "foreign", mounted);
      const sha = s.git(mounted, "rev-parse", "HEAD").trim();
      open(
        "foreign",
        "--repo",
        repo,
        "--branch",
        "foreign",
        "--worktree",
        mounted,
        "--base",
        sha,
        "--head",
        sha,
      );
      for (const id of ["victim", "locks"]) s.privateFile(runs + "/" + id + "/other/cache", "free");
      const locked = s.privateFile(runs + "/locks/cache/payload", "locked");
      const lock = s.privateFile(runs + "/locks/cache/build.lock", JSON.stringify({ pid: process.pid }));
      const fd = openSync(lock, "r+");
      try {
        expect(lockFileDescriptor(fd, true)).toBe(true);
        for (const id of ["victim", "locks"]) {
          const result = json("ledger", "prune", "--heavy-runs", "--task", id, "--apply", "--json");
          expect(result.deleted_bytes).toBe(4);
          expect(existsSync(join(s.work, runs, id, "other/cache"))).toBe(false);
        }
        expect(readFileSync(locked, "utf8")).toBe("locked");
        expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(process.pid);
        expect(readFileSync(join(mounted, "payload"), "utf8")).toBe("tracked");
        expect(s.git(mounted, "rev-parse", "HEAD").trim()).toBe(sha);
      } finally {
        closeSync(fd);
      }
    });
  },
  timeout,
);

test(
  "T10 on_close partial cleanup failure warns without invalidating successful close",
  () => {
    withCleanupFixture(({ s, configure, open, call, snapshot }) => {
      configure({ runs_cleanup: { triggers: ["on_close"], reclaimable_globs: ["**/cache"] } });
      open("closing");
      const locked = runs + "/closing/parent/cache";
      const free = runs + "/closing/cache";
      s.privateFile(locked, "first");
      s.privateFile(free, "second");
      const parent = join(s.work, runs, "closing", "parent");
      chmodSync(parent, 0o555);
      try {
        const result = call("ledger", "close", "closing", "--no-archive");
        expect(result.code, result.out + result.err).toBe(0);
        expect(JSON.parse(result.out)).toBeTruthy();
        expect(result.err).toMatch(/warn|fail/i);
        expect(result.err + result.out).toMatch(/6\s*(?:bytes?|B)\b/i);
        expect(s.read(locked)).toBe("first");
        expect(existsSync(join(s.work, free))).toBe(false);
        expect(snapshot().tasks).toContainEqual(
          expect.objectContaining({ task_id: "closing", status: "CLOSED" }),
        );
      } finally {
        chmodSync(parent, 0o755);
      }
    });
  },
  timeout,
);

test(
  "T06 independent activity markers and lease path references retain affected scope",
  () => {
    withCleanupFixture(({ s, configure, open, close, json }) => {
      configure({
        runs_cleanup: {
          allow_active_task_cleanup: true,
          keep_recent: 0,
          reclaimable_globs: ["**/cache", "**/verify", "**/lease-*.json"],
        },
      });
      for (const id of ["verify-marker", "directory-marker", "lease-marker", "invalid-marker", "positive"]) {
        open(id);
        close(id);
        s.privateFile(runs + "/" + id + "/cache/payload", id);
      }
      const verify = s.privateFile(
        runs + "/verify-marker/verify/verify-" + crypto.randomUUID() + "." + process.pid + ".active",
        "active",
      );
      const directory = s.privateFile(runs + "/directory-marker/cache/.active", String(process.pid));
      const target = join(s.work, runs, "lease-marker", "cache");
      const lease = s.privateFile(
        runs + "/lease-marker/marker/lease-reference.json",
        JSON.stringify({ pid: process.pid, cwd: target }),
      );
      const invalid = s.privateFile(runs + "/invalid-marker/cache/lease-invalid.json", "{");
      const result = json("ledger", "prune", "--heavy-runs", "--apply", "--json");
      expect(result.deleted).toContain(runs + "/positive/cache");
      expect(existsSync(join(s.work, runs, "positive", "cache"))).toBe(false);
      for (const id of ["verify-marker", "directory-marker", "lease-marker", "invalid-marker"]) {
        expect(s.read(runs + "/" + id + "/cache/payload")).toBe(id);
      }
      for (const path of [verify, directory, lease, invalid]) expect(existsSync(path)).toBe(true);
    });
  },
  timeout,
);

test(
  "R1 legacy manual matches keep ordinary logs eligible, while reclaimable matches protect them",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { extra_globs: ["**/*.log"], reclaimable_globs: ["explicit"] } });
      open("terminal");
      close("terminal");
      const heavy = s.privateFile(runs + "/terminal/node_modules/ordinary.log", "heavy");
      const legacy = s.privateFile(runs + "/terminal/ordinary.log", "legacy");
      const explicit = s.privateFile(runs + "/terminal/explicit/ordinary.log", "protected");
      const result = prune("--apply");
      expect(result.deleted_bytes).toBe(11);
      expect(existsSync(heavy)).toBe(false);
      expect(existsSync(legacy)).toBe(false);
      expect(readFileSync(explicit, "utf8")).toBe("protected");
    });
  },
  timeout,
);

test(
  "R1 cross-task lease preserves targeted terminal cache, and permits adjacent deletion",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { reclaimable_globs: ["**/cache"] } });
      open("owner");
      open("victim");
      close("victim");
      const payload = s.privateFile(runs + "/victim/cache/payload", "live");
      const adjacent = s.privateFile(runs + "/victim/other/cache", "free");
      const lease = s.privateFile(
        runs + "/owner/marker/lease-reference.json",
        JSON.stringify({ pid: process.pid, cwd: join(s.work, runs, "victim", "cache") }),
      );
      const result = prune("--task", "victim", "--apply");
      expect(result.deleted_bytes).toBe(4);
      expect(existsSync(adjacent)).toBe(false);
      expect(readFileSync(payload, "utf8")).toBe("live");
      expect(JSON.parse(readFileSync(lease, "utf8")).pid).toBe(process.pid);
      rmSync(lease);
      expect(prune("--task", "victim", "--apply").deleted_bytes).toBe(4);
      expect(existsSync(payload)).toBe(false);
    });
  },
  timeout,
);

test(
  "R1 independent checkout with Git index lock preserves uncommitted files",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { reclaimable_globs: ["**/cache"] } });
      open("victim");
      close("victim");
      const path = join(s.work, runs, "victim", "cache");
      const source = join(s.root, "clone-source");
      s.privateFile("../clone-source/payload", "tracked");
      s.git(source, "init", "-b", "main");
      s.git(source, "add", "payload");
      s.git(
        source,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-m",
        "fixture",
      );
      s.git(s.work, "clone", source, path);
      const payload = s.privateFile(runs + "/victim/cache/payload", "uncommitted");
      const preview = prune("--task", "victim");
      expect(
        preview.candidates.some(
          (candidate: string) =>
            candidate === runs + "/victim/cache" || candidate === runs + "/victim/cache/payload",
        ),
      ).toBe(true);
      const lock = s.privateFile(runs + "/victim/cache/.git/index.lock", "lock");
      const free = s.privateFile(runs + "/victim/other/cache", "free");
      const result = prune("--task", "victim", "--apply");
      expect(result.deleted_bytes).toBe(4);
      expect(existsSync(free)).toBe(false);
      expect(readFileSync(payload, "utf8")).toBe("uncommitted");
      expect(readFileSync(lock, "utf8")).toBe("lock");
      expect(s.git(path, "show", "HEAD:payload").trim()).toBe("tracked");
    });
  },
  timeout,
);

test(
  "R1 on_close reports uncertain lease ownership and preserves affected cache",
  () => {
    withCleanupFixture(({ s, configure, open, call }) => {
      configure({ runs_cleanup: { triggers: ["on_close"], reclaimable_globs: ["cache"] } });
      open("closing");
      const cache = s.privateFile(runs + "/closing/cache/payload", "keep");
      const marker = s.privateFile(runs + "/closing/marker/lease-invalid.json", "{");
      const result = call("ledger", "close", "closing", "--no-archive");
      expect(result.code, result.out + result.err).toBe(0);
      expect(JSON.parse(result.out)).toBeTruthy();
      expect(result.err).toMatch(/warn.*cleanup|cleanup.*warn/i);
      expect(readFileSync(cache, "utf8")).toBe("keep");
      expect(readFileSync(marker, "utf8")).toBe("{");
    });
  },
  timeout,
);

test(
  "R1 relative lease cwd protects a sibling cache outside the marker directory",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { reclaimable_globs: ["**/cache"] } });
      open("victim");
      close("victim");
      const payload = s.privateFile(runs + "/victim/cache/payload", "live");
      const adjacent = s.privateFile(runs + "/victim/other/cache", "free");
      const lease = s.privateFile(
        runs + "/victim/marker/lease-relative.json",
        JSON.stringify({ pid: process.pid, cwd: "../cache" }),
      );
      expect(prune("--task", "victim", "--apply").deleted_bytes).toBe(4);
      expect(existsSync(adjacent)).toBe(false);
      expect(readFileSync(payload, "utf8")).toBe("live");
      expect(JSON.parse(readFileSync(lease, "utf8")).cwd).toBe("../cache");
    });
  },
  timeout,
);
