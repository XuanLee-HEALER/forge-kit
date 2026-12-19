import { expect, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { kit } from "../helpers/sandbox";
import { mib, runs, withCleanupFixture } from "./heavy-runs-extension-fixture";

const timeout = 60_000;

test(
  "Q1 explicit file selection preserves an eligible temporary directory candidate",
  () => {
    withCleanupFixture(({ s, configure, open, close, sized, prune }) => {
      configure({ runs_cleanup: { extra_globs: ["payload/small.bin"] } });
      open("threshold");
      close("threshold");
      const directory = runs + "/threshold/payload";
      sized(directory + "/large.bin", 256 * mib);
      s.privateFile(directory + "/small.bin", "data");

      const expected = { candidates: [directory], estimated_bytes: 256 * mib + 4, failed: [] };
      expect(prune()).toMatchObject({ ...expected, deleted: [], deleted_bytes: 0 });
      expect(prune("--apply")).toMatchObject({
        ...expected,
        deleted: [directory],
        deleted_bytes: expected.estimated_bytes,
      });
      expect(existsSync(join(s.work, directory))).toBe(false);
    });
  },
  timeout,
);

test(
  "Q2 and B2 prevent deletion after a task reopens during recursive candidate recheck",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune, snapshot }) => {
      configure({ runs_cleanup: { extra_globs: ["dist"] } });
      open("reopened");
      close("reopened");
      const directory = runs + "/reopened/dist";
      s.privateFile(directory + "/work.md", "keep");
      expect(prune()).toMatchObject({ candidates: [directory], failed: [], estimated_bytes: 4 });
      const preload = s.privateFile(
        "../reopen-on-recheck.ts",
        `
        import { mock } from "bun:test";
        import * as fs from "node:fs";
        import { Ledger } from ${JSON.stringify(join(kit, "src/ledger/ledger.ts"))};

        const real = { ...fs };
        const directory = ${JSON.stringify(join(realpathSync(s.work), directory))};
        let reads = 0;
        mock.module("node:fs", () => ({
          ...real,
          readdirSync(path, ...args) {
            const children = real.readdirSync(path, ...args);
            // Selection reads this directory once. Its second read is the content recheck.
            if (path === directory && ++reads === 2) {
              const writer = new Ledger(${JSON.stringify(s.work)});
              try {
                writer.reopenTask({ task_id: "reopened", actor: "tool" });
              } finally {
                writer.closeDb();
              }
            }
            return children;
          },
        }));
        `,
      );
      const result = s.run([
        "bun",
        "--preload",
        preload,
        join(kit, "src/bin/cli.ts"),
        "ledger",
        "prune",
        "--heavy-runs",
        "--apply",
      ]);
      expect(result.code, result.out + result.err).toBe(1);
      expect(JSON.parse(result.out)).toMatchObject({
        candidates: [directory],
        failed: [directory],
        deleted: [],
        estimated_bytes: 4,
        deleted_bytes: 0,
      });
      const after = snapshot();
      expect(after.tasks).toEqual([expect.objectContaining({ task_id: "reopened", status: "OPEN" })]);
      expect(after.events.at(-1)).toMatchObject({ event_type: "TASK_REOPENED" });
      expect(s.read(directory + "/work.md")).toBe("keep");
    });
  },
  timeout,
);

test(
  "Q3 protects registered evidence whose raw path traverses a symlink before dot-dot",
  () => {
    withCleanupFixture(({ s, configure, open, close, prune }) => {
      configure({ runs_cleanup: { extra_globs: ["dist"] } });
      open("linked-report");
      const scope = runs + "/linked-report/dist";
      const absolute = s.privateFile(scope + "/deep/proof.ndjson", "absolute evidence");
      const relative = s.privateFile(scope + "/deep/receipt.ndjson", "relative evidence");
      const safe = scope + "/safe/leaf";
      s.privateFile(safe, "safe");
      s.privateFile(scope + "/deep/sub/anchor", "temporary");
      symlinkSync("deep/sub", join(s.work, scope, "alias"));
      const rawAbsolute = s.work + "/" + scope + "/alias/../proof.ndjson";
      const rawRelative = scope + "/alias/../receipt.ndjson";
      expect(readFileSync(rawAbsolute, "utf8")).toBe("absolute evidence");
      expect(readFileSync(s.work + "/" + rawRelative, "utf8")).toBe("relative evidence");
      const db = new Ledger(s.work);
      try {
        for (const report of [rawAbsolute, rawRelative]) {
          db.recordEvidence({
            task_id: "linked-report",
            kind: "review",
            status: "pass",
            source: "tool",
            summary: "Fixture evidence",
            meta: { report_path: report },
          });
        }
      } finally {
        db.closeDb();
      }
      close("linked-report");

      const result = prune("--apply");
      expect(result).toMatchObject({
        candidates: expect.arrayContaining([scope + "/safe"]),
        deleted: expect.arrayContaining([scope + "/safe"]),
        retained: expect.arrayContaining([
          scope,
          scope + "/deep",
          scope + "/deep/proof.ndjson",
          scope + "/deep/receipt.ndjson",
        ]),
        failed: [],
      });
      expect(readFileSync(absolute, "utf8")).toBe("absolute evidence");
      expect(readFileSync(relative, "utf8")).toBe("relative evidence");
      expect(existsSync(join(s.work, safe))).toBe(false);
    });
  },
  timeout,
);

test(
  "Q4 retains and reports an ambiguous task directory shared by case-variant IDs",
  () => {
    withCleanupFixture(({ s, configure, open, close, call }) => {
      configure({ runs_cleanup: { extra_globs: ["**/*.ndjson"] } });
      const closed = runs + "/case";
      const opened = runs + "/CASE";
      open("case");
      s.privateFile(closed + "/closed.ndjson", "closed");
      close("case");
      open("CASE");
      s.privateFile(opened + "/active.ndjson", "active");
      const closedStat = lstatSync(join(s.work, closed));
      const openedStat = lstatSync(join(s.work, opened));
      const shared = closedStat.dev === openedStat.dev && closedStat.ino === openedStat.ino;

      const reply = call("ledger", "prune", "--heavy-runs", "--apply");
      const result = JSON.parse(reply.out);
      if (shared) {
        expect(reply.code, reply.out + reply.err).toBe(1);
        expect(result).toMatchObject({
          candidates: [],
          deleted: [],
          retained: expect.arrayContaining([closed]),
          failed: expect.arrayContaining([closed]),
          estimated_bytes: 0,
          deleted_bytes: 0,
        });
        expect(s.read(closed + "/closed.ndjson")).toBe("closed");
      } else {
        expect(reply.code, reply.out + reply.err).toBe(0);
        expect(result).toMatchObject({
          candidates: [closed + "/closed.ndjson"],
          deleted: [closed + "/closed.ndjson"],
          retained: expect.arrayContaining([opened]),
          failed: [],
          estimated_bytes: 6,
          deleted_bytes: 6,
        });
      }
      expect(s.read(opened + "/active.ndjson")).toBe("active");
    });
  },
  timeout,
);

test(
  "B1 prune help preserves the baseline report safeguards alongside explicit selection guidance",
  () => {
    withCleanupFixture(({ call }) => {
      const result = call("ledger", "prune", "--help");
      expect(result.code, result.out + result.err).toBe(0);
      const help = result.out.replace(/\s+/g, " ");
      expect(help).toContain(
        "Save reports outside clones and dependencies first. Unknown formats and registered reports are retained in ordinary directories.",
      );
      expect(help).toContain("extensions.runs_cleanup.extra_globs");
      expect(help).toContain("protect_globs");
    });
  },
  timeout,
);
