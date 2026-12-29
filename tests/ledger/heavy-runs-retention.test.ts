import { expect, test } from "bun:test";
import { existsSync, renameSync, statSync, symlinkSync, truncateSync } from "node:fs";
import { join } from "node:path";
import { pruneHeavyRuns } from "../../src/ledger/maintenance/heavy-runs";
import { Ledger } from "../../src/ledger/ledger";
import { withReviewDelivery } from "../helpers/review-delivery";
import { sandbox } from "../helpers/sandbox";

test("heavy-runs preserves ordinary repositories and ambiguous or registered results", () => {
  withReviewDelivery(({ s, task, base, change, ledger }) => {
    const scope = `.workbench/runs/${task}`;
    const ordinary = scope + "/local";
    const unknown = scope + "/scratch";
    const candidate = scope + "/sample";
    const unknownArchive = scope + "/payload/archive.tar";
    const head = change("revision under review");
    const dataSize = 256 * 1024 ** 2;
    const kept = {
      [ordinary + "/finding.md"]: "uncommitted local report",
      [unknown + "/stamp"]: "completed step fixture",
      [scope + "/first/finding"]: "first review\n".repeat(90_000),
      [scope + "/second/finding.rst"]: "second review\n".repeat(90_000),
      [scope + "/third/finding.bin"]: "third review\n",
    };
    for (const [path, body] of Object.entries(kept)) s.privateFile(path, body);
    s.git(join(s.work, ordinary), "init", "-b", "main");
    for (const [index, path] of Object.keys(kept).slice(2).entries()) {
      const outcome = ledger(
        "review-record",
        task,
        "--base",
        base,
        "--head",
        head,
        "--role",
        ["business", "quality", "comments"][index],
        "--status",
        "pass",
        "--summary",
        "Checked revision",
        "--report",
        join(s.work, path),
      );
      expect(JSON.parse(outcome.payload_json).meta.report_path).toBe(join(s.work, path));
    }

    expect(ledger("close", task, "--no-archive", "--force", "--reason", "Fixture closure").task.status).toBe(
      "CLOSED",
    );
    truncateSync(s.privateFile(unknownArchive, "fixture archive"), dataSize);
    const keptDirs = [ordinary, unknown, scope + "/first", scope + "/second", scope + "/third"];
    for (const path of [...keptDirs, candidate]) {
      truncateSync(s.privateFile(path + "/sample.bin", ""), dataSize);
    }
    const preserved = () => {
      expect(statSync(join(s.work, unknownArchive)).size).toBe(dataSize);
      for (const [path, body] of Object.entries(kept)) expect(s.read(path)).toBe(body);
      for (const directory of keptDirs)
        expect(statSync(join(s.work, directory, "sample.bin")).size).toBe(dataSize);
      expect(s.git(join(s.work, ordinary), "rev-parse", "--is-inside-work-tree").trim()).toBe("true");
    };

    const selected = candidate;
    s.privateFile(candidate + "/nested/small.bin", "sample");
    const receipt = (apply: boolean) => {
      const result = ledger("prune", "--heavy-runs", ...(apply ? ["--apply"] : []));
      expect(result).toMatchObject({
        candidates: [selected],
        deleted: apply ? [selected] : [],
        failed: [],
        estimated_bytes: dataSize + "sample".length,
        deleted_bytes: apply ? dataSize + "sample".length : 0,
      });
      expect(result.retained).toEqual(expect.arrayContaining([...keptDirs, scope + "/payload"]));
      expect(
        result.retained.some((path: string) => path === selected || path.startsWith(selected + "/")),
      ).toBe(false);
    };

    receipt(false);
    preserved();
    expect(statSync(join(s.work, selected, "sample.bin")).size).toBe(dataSize);
    receipt(true);
    preserved();
    expect(existsSync(join(s.work, selected))).toBe(false);
  });
}, 30_000);

test("Q6 heavy-runs refuses a candidate whose parent is replaced by a symlink", () => {
  const s = sandbox();
  try {
    s.fresh();
    const task = "parent-replacement";
    s.ok([s.forge, "ledger", "open", "--id", task, "--title", task, "--endpoint", "investigation"]);
    s.ok([s.forge, "ledger", "close", task, "--no-archive"]);
    const parent = `.workbench/runs/${task}/nested`;
    const selected = parent + "/node_modules";
    const moved = parent + "-moved";
    const outside = "outside/node_modules/fixture";
    s.privateFile(selected + "/fixture", "original");
    s.privateFile(outside, "external");

    const ledger = new Ledger(s.work);
    try {
      // Force replacement between the apply-time filesystem and task-state checks.
      const getTask = ledger.getTask.bind(ledger);
      let reads = 0;
      ledger.getTask = (id) => {
        const state = getTask(id);
        if (id === task && ++reads === 2) {
          renameSync(join(s.work, parent), join(s.work, moved));
          symlinkSync(join(s.work, "outside"), join(s.work, parent));
        }
        return state;
      };

      expect(pruneHeavyRuns(ledger, true)).toMatchObject({
        candidates: [selected],
        failed: [selected],
        deleted: [],
        estimated_bytes: "original".length,
        deleted_bytes: 0,
      });
      expect(reads).toBe(2);
      expect(s.read(outside)).toBe("external");
      expect(s.read(moved + "/node_modules/fixture")).toBe("original");
    } finally {
      ledger.closeDb();
    }
  } finally {
    s.cleanup();
  }
}, 30_000);
