import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { kit, type Sandbox } from "../helpers/sandbox";
import { mib, runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

const timeout = 60_000;
const cli = join(kit, "src/bin/cli.ts");
const quoted = JSON.stringify;
type SafetyReceipt = {
  candidates: string[];
  deleted: string[];
  deleted_bytes: number;
  failed: string[];
  retained: string[];
};

function faultedApply(s: Sandbox, code: string): SafetyReceipt {
  const preload = s.privateFile("../fault.ts", code);
  const result = s.run(["bun", "--preload", preload, cli, "ledger", "prune", "--heavy-runs", "--apply"]);
  expect(result.code, result.out + result.err).toBe(1);
  return JSON.parse(result.out);
}

test(
  "T06 only terminal tasks are eligible and symbolic links never redirect cleanup",
  () => {
    withCleanupFixture(({ s, configure, ledger, open, close, prune, call }) => {
      configure({ runs_cleanup: { extra_globs: ["**/*.pick", "entry-link", "linked-folder"] } });
      for (const id of ["closed", "opened", "cancelled", "abandoned", "handed-off", "linked-task"]) open(id);
      close("closed");
      close("linked-task");
      ledger("cancel", "cancelled", "--reason", "fixture");
      ledger("abandon", "abandoned", "--reason", "fixture", "--json");
      const db = new Ledger(s.work);
      try {
        db.db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id='handed-off'").run();
      } finally {
        db.closeDb();
      }
      for (const id of ["closed", "opened", "unknown", "cancelled", "abandoned", "handed-off"])
        s.privateFile(runs + "/" + id + "/file.pick", id);

      const outside = s.privateFile("../outside/file.pick", "external");
      const outsideDir = join(s.root, "outside");
      const scope = runs + "/closed";
      const dependencies = scope + "/node_modules";
      const size = "closedinsidecancelledabandoned".length;
      s.privateFile(dependencies + "/actual", "inside");
      symlinkSync(outside, join(s.work, dependencies, "file-link"));
      symlinkSync(outsideDir, join(s.work, dependencies, "dir-link"));
      symlinkSync(outsideDir, join(s.work, scope, "linked-folder"));
      symlinkSync(outside, join(s.work, scope, "symbolic.pick"));
      const taskLink = join(s.work, runs, "linked-task");
      rmSync(taskLink, { recursive: true, force: true });
      symlinkSync(outsideDir, taskLink);
      const runsPath = join(s.work, runs);
      const moved = runsPath + "-fixture";
      renameSync(runsPath, moved);
      symlinkSync(outsideDir, runsPath);
      try {
        const refused = call("ledger", "prune", "--heavy-runs", "--apply");
        expect(refused.code, refused.out + refused.err).toBe(1);
        expect(refused.err + refused.out).toMatch(/runs|symbolic|unsafe/i);
        expect(readFileSync(outside, "utf8")).toBe("external");
      } finally {
        rmSync(runsPath);
        renameSync(moved, runsPath);
      }
      const applied = prune("--apply");
      expect(applied.candidates.sort()).toEqual([
        runs + "/abandoned/file.pick",
        runs + "/cancelled/file.pick",
        scope + "/file.pick",
        dependencies,
      ]);
      expect(applied.deleted.sort()).toEqual(applied.candidates);
      expect(applied).toMatchObject({ failed: [], estimated_bytes: size, deleted_bytes: size });
      expect(existsSync(join(s.work, dependencies))).toBe(false);
      for (const id of ["opened", "unknown", "handed-off"])
        expect(s.read(runs + "/" + id + "/file.pick")).toBe(id);
      for (const path of [
        taskLink,
        join(s.work, scope, "symbolic.pick"),
        join(s.work, scope, "linked-folder"),
      ])
        expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(readFileSync(outside, "utf8")).toBe("external");
    });
  },
  timeout,
);

for (const change of ["status", "ancestor", "identity", "size", "mtime", "evidence", "descendant"] as const) {
  test(
    "T07 apply rejects a planned candidate after a change to " + change,
    () => {
      withCleanupFixture(({ s, configure, open, close, ledger, prune, snapshot }) => {
        configure({ runs_cleanup: { extra_globs: ["**/selected"] } });
        open("changed");
        if (change === "identity") ledger("abandon", "changed", "--reason", "fixture", "--json");
        else close("changed");
        const tree = change === "evidence" || change === "descendant";
        const relative = runs + "/changed/parent/selected";
        const selected = join(realpathSync(s.work), relative);
        const file = tree ? selected + "/child" : selected;
        const parent = join(realpathSync(s.work), runs, "changed", "parent");
        const outside = s.privateFile("../outside/selected", "sentinel");
        const moved = parent + "-moved";
        s.privateFile(tree ? relative + "/child" : relative, "first");
        const fixed = 1_700_000_000;
        utimesSync(file, fixed, fixed);
        if (tree) utimesSync(selected, fixed, fixed);
        expect(prune()).toMatchObject({ candidates: [relative], failed: [], estimated_bytes: 5 });
        const before = snapshot();
        const patch = {
          status: `writer.db.query("UPDATE tasks SET status='OPEN' WHERE task_id='changed'").run();`,
          ancestor: `renameSync(${quoted(parent)}, ${quoted(moved)}); symlinkSync(${quoted(join(s.root, "outside"))}, ${quoted(parent)});`,
          identity: "replace();",
          size: "writeFileSync(file, 'larger'); utimesSync(file, fixed, fixed);",
          mtime: "writeFileSync(file, 'other'); utimesSync(file, fixed + 1, fixed + 1);",
          evidence: `withImmediateTx(writer.db, () => appendEventInTx(writer.db, {
          task_id: id, event_type: "EVIDENCE_CAPTURED", actor: "tool",
          payload: { meta: { report_path: file } },
        }));`,
          descendant: "replace(); utimesSync(selected, fixed, fixed);",
        }[change];
        const receipt = faultedApply(
          s,
          `
        import {lstatSync, renameSync, symlinkSync, utimesSync, writeFileSync} from "node:fs";
        import {Ledger} from ${quoted(join(kit, "src/ledger/store.ts"))};
        import {appendEventInTx, withImmediateTx} from ${quoted(join(kit, "src/ledger/base/transactions.ts"))};
        const file = ${quoted(file)}, selected = ${quoted(selected)}, fixed = ${fixed};
        const replace = () => {
          const original = lstatSync(file);
          renameSync(file, file + "-original");
          writeFileSync(file, "other");
          utimesSync(file, fixed, fixed);
          const replaced = lstatSync(file);
          if (replaced.ino === original.ino || replaced.size !== original.size || replaced.mtimeMs !== original.mtimeMs)
            throw new Error("Invalid replacement fixture");
        };
        const getTask = Ledger.prototype.getTask;
        let calls = 0;
        Ledger.prototype.getTask = function(id) {
          if (id === "changed" && ++calls === 2) {
            const writer = new Ledger(this.workbenchRoot);
            try { ${patch} } finally { writer.closeDb(); }
          }
          return getTask.call(this, id);
        };
      `,
        );
        expect(receipt).toMatchObject({
          candidates: [relative],
          estimated_bytes: 5,
          deleted: [],
          failed: [relative],
          deleted_bytes: 0,
        });
        expect(readFileSync(outside, "utf8")).toBe("sentinel");
        if (change === "ancestor") {
          expect(lstatSync(parent).isSymbolicLink()).toBe(true);
          expect(s.read(join(runs, "changed", "parent-moved", "selected"))).toBe("first");
        } else {
          const desired =
            change === "size"
              ? "larger"
              : ["identity", "mtime", "descendant"].includes(change)
                ? "other"
                : "first";
          expect(readFileSync(file, "utf8")).toBe(desired);
        }
        const after = snapshot();
        if (change === "evidence") {
          expect(after.events).toHaveLength(before.events.length + 1);
          expect(after.events.at(-1)).toMatchObject({
            event_type: "EVIDENCE_CAPTURED",
            payload_json: expect.stringContaining(file),
          });
        } else if (change === "status") {
          expect(after.tasks).toEqual([expect.objectContaining({ task_id: "changed", status: "OPEN" })]);
          expect(after.events).toEqual(before.events);
        } else expect(after).toEqual(before);
      });
    },
    timeout,
  );
}

test(
  "T08 mid-tree permission failure counts completed unlinks and is safely retryable",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { extra_globs: ["doomed", "safe"] } });
      open("partial");
      close("partial");
      const scope = runs + "/partial";
      const tree = scope + "/doomed";
      const safe = scope + "/safe";
      const children = ["partial-a", "partial-b"];
      for (const name of children) s.privateFile(tree + "/" + name, "data");
      s.privateFile(safe, "safe file");
      // The real first unlink succeeds; the injected failure return rejects the second.
      const failed = faultedApply(
        s,
        `
      import {mock} from "bun:test";
      import * as ffi from "bun:ffi";
      const real = {...ffi};
      let count = 0;
      mock.module("bun:ffi", () => ({
        ...real, dlopen(...args) {
          const lib = real.dlopen(...args);
          if (!lib.symbols.unlinkat) return lib;
          const symbols = {...lib.symbols};
          return {close: lib.close, symbols: {...symbols, unlinkat(fd, name, flags) {
            if (["partial-a", "partial-b"].includes(String(new real.CString(name))) && ++count === 2) return -1;
            return symbols.unlinkat(fd, name, flags);
          }}};
        },
      }));
    `,
      );
      failed.candidates.sort();
      expect(failed).toMatchObject({
        candidates: [tree, safe],
        failed: [tree],
        deleted: [safe],
        estimated_bytes: 17,
        deleted_bytes: 13,
      });
      const left = children.filter((name) => existsSync(join(s.work, tree, name)));
      expect(left).toHaveLength(1);
      expect(s.read(tree + "/" + left[0])).toBe("data");
      expect(existsSync(join(s.work, safe))).toBe(false);
      expect(prune("--apply")).toMatchObject({
        candidates: [tree],
        failed: [],
        deleted: [tree],
        estimated_bytes: 4,
        deleted_bytes: 4,
      });
      expect(prune("--apply")).toMatchObject({
        candidates: [],
        failed: [],
        deleted: [],
        estimated_bytes: 0,
        deleted_bytes: 0,
      });
    });
  },
  timeout,
);

for (const danger of ["fifo", "cross-device", "unreadable"] as const) {
  test(
    "T08 dangerous " + danger + " contents preserve the selected tree and permit an independent candidate",
    () => {
      withCleanupFixture(({ s, configure, open, close, call }) => {
        configure({ runs_cleanup: { extra_globs: ["unsafe", "safe"] } });
        open("danger");
        close("danger");
        const scope = runs + "/danger";
        const unsafe = scope + "/unsafe";
        const safe = scope + "/safe";
        const hazard = unsafe + "/hazard";
        const absolute = join(realpathSync(s.work), hazard);
        const inherited = unsafe + "/inherited";
        s.privateFile(inherited, "tree");
        s.privateFile(safe, "safe");
        let result: SafetyReceipt;
        if (danger === "fifo") {
          s.ok(["mkfifo", absolute]);
          const reply = call("ledger", "prune", "--heavy-runs", "--apply");
          expect(reply.code, reply.out + reply.err).toBe(1);
          result = JSON.parse(reply.out);
          expect(lstatSync(absolute).isFIFO()).toBe(true);
        } else {
          mkdirSync(absolute);
          s.privateFile(hazard + "/inside", "keep");
          const injection =
            danger === "cross-device"
              ? `lstatSync(path, ...args) {
               const stat = real.lstatSync(path, ...args);
               if (path === hazard) stat.dev += 1;
               return stat;
             }`
              : `readdirSync(path, ...args) {
               if (path === hazard) throw Object.assign(new Error("denied"), {code: "EACCES"});
               return real.readdirSync(path, ...args);
             }`;
          result = faultedApply(
            s,
            `
          import {mock} from "bun:test";
          import * as fs from "node:fs";
          const real = {...fs}, hazard = ${quoted(absolute)};
          mock.module("node:fs", () => ({...real, ${injection}}));
        `,
          );
          expect(s.read(hazard + "/inside")).toBe("keep");
        }
        expect(result.candidates.sort()).toEqual([safe, inherited]);
        expect(result.deleted.sort()).toEqual([safe, inherited]);
        expect(result.deleted_bytes).toBe(8);
        expect(result.failed).toContain(hazard);
        expect(result.retained).toContain(unsafe);
        expect(lstatSync(join(s.work, unsafe)).isDirectory()).toBe(true);
        expect(existsSync(join(s.work, inherited))).toBe(false);
        expect(existsSync(join(s.work, safe))).toBe(false);
      });
    },
    timeout,
  );
}

test(
  "T10 default threshold preserves a pure temporary parent with a selected child",
  () => {
    withCleanupFixture(({ s, open, close, sized, prune }) => {
      open("nested");
      const parent = runs + "/nested/parent";
      const child = parent + "/child";
      sized(child + "/large.bin", 256 * mib);
      s.privateFile(parent + "/small.bin", "keep");
      close("nested");
      expect(lstatSync(join(s.work, child, "large.bin")).size).toBe(256 * mib);
      expect(prune("--apply")).toMatchObject({
        candidates: [child],
        deleted: [child],
        estimated_bytes: 256 * mib,
        deleted_bytes: 256 * mib,
        failed: [],
      });
      expect(s.read(parent + "/small.bin")).toBe("keep");
      expect(existsSync(join(s.work, child))).toBe(false);
    });
  },
  timeout,
);

for (const change of ["candidate", "ancestor", "state", "report", "live", "recency"] as const) {
  test(
    "T07 active cache revalidation catches " + change + " changes",
    () => {
      withCleanupFixture(({ s, configure, open, json }) => {
        configure({
          runs_cleanup: { allow_active_task_cleanup: true, keep_recent: 1, reclaimable_globs: ["**/cache"] },
        });
        open("changed");
        const selected = runs + "/changed/old/cache";
        const newest = runs + "/changed/new/cache";
        const oldFile = s.privateFile(selected + "/payload", "first");
        const newerFile = s.privateFile(newest + "/payload", "new");
        const oldDir = join(s.work, selected);
        const newDir = join(s.work, newest);
        for (const path of [oldFile, oldDir]) utimesSync(path, 100, 100);
        for (const path of [newerFile, newDir]) utimesSync(path, 200, 200);
        expect(json("ledger", "prune", "--active-caches", "--json").candidates).toEqual([selected]);
        const patch = {
          candidate:
            "renameSync(oldDir, oldDir + '-original'); mkdirSync(oldDir); writeFileSync(file, 'other');",
          ancestor:
            "renameSync(parent, parent + '-original'); mkdirSync(oldDir, {recursive:true}); writeFileSync(file,'other');",
          state: "writer.db.query(\"UPDATE tasks SET status='CLOSED' WHERE task_id='changed'\").run();",
          report:
            "writer.recordEvidence({task_id:id,kind:'review',status:'pass',source:'tool',summary:'new report',meta:{report_path:file}});",
          live: "writeFileSync(join(dirname(parent), 'lease-new.json'), JSON.stringify({pid:process.pid,cwd:oldDir}));",
          recency: "utimesSync(newFile,50,50); utimesSync(dirname(newFile),50,50);",
        }[change];
        const preload = s.privateFile(
          "../active-fault.ts",
          `
        import { mkdirSync, renameSync, writeFileSync, utimesSync } from "node:fs";
        import { join, dirname } from "node:path";
        import { Ledger } from ${quoted(join(kit, "src/ledger/store.ts"))};
        const file = ${quoted(oldFile)}, newFile = ${quoted(newerFile)}, oldDir = dirname(file), parent = dirname(oldDir);
        const getTask = Ledger.prototype.getTask;
        let calls = 0;
        Ledger.prototype.getTask = function(id) {
          if (id === "changed" && ++calls === 2) {
            const writer = new Ledger(this.workbenchRoot);
            try { ${patch} } finally { writer.closeDb(); }
          }
          return getTask.call(this,id);
        };
      `,
        );
        const result = s.run([
          "bun",
          "--preload",
          preload,
          cli,
          "ledger",
          "prune",
          "--active-caches",
          "--apply",
          "--json",
        ]);
        expect(result.code, result.out + result.err).not.toBe(0);
        expect(JSON.parse(result.out)).toMatchObject({
          candidates: [selected],
          failed: [selected],
          deleted: [],
          deleted_bytes: 0,
        });
        expect(readFileSync(oldFile, "utf8")).toBe(
          ["ancestor", "candidate"].includes(change) ? "other" : "first",
        );
        expect(readFileSync(newerFile, "utf8")).toBe("new");
      });
    },
    timeout,
  );
}
