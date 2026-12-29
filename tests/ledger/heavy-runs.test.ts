import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
} from "node:fs";
import { join } from "node:path";
import { Ledger } from "../../src/ledger/ledger";
import { sandbox } from "../helpers/sandbox";

const mib = 1024 ** 2;
const threshold = 256 * mib;
const gib = 1024 ** 3;
const runs = ".workbench/runs";

function fixture() {
  const s = sandbox();
  try {
    s.fresh();
    const call = (...args: string[]) => s.run([s.forge, "ledger", ...args]);
    const ledger = (...args: string[]) => JSON.parse(s.ok([s.forge, "ledger", ...args]));
    const add = (id: string, state: "CLOSED" | "OPEN" | "CANCELLED" | "ABANDONED" | "HANDED_OFF") => {
      ledger("open", "--id", id, "--title", id, "--endpoint", "investigation");
      if (state === "CLOSED") {
        ledger("close", id, "--no-archive");
      } else if (state === "CANCELLED") {
        ledger("cancel", id, "--reason", "fixture done");
      } else if (state === "ABANDONED") {
        ledger("abandon", id, "--reason", "fixture done", "--json");
      } else if (state === "HANDED_OFF") {
        const db = new Ledger(s.work);
        try {
          // Seed a handed-off state without introducing a remote delivery workflow.
          db.db.query("UPDATE tasks SET status=? WHERE task_id=?").run(state, id);
        } finally {
          db.closeDb();
        }
      }
    };
    const sized = (path: string, size: number) => truncateSync(s.privateFile(path, ""), size);
    const prune = (...args: string[]) => ledger("prune", "--heavy-runs", ...args);
    return { s, call, add, sized, prune };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

function sizes(directory: string, prefix = ""): Record<string, number> {
  const entries: Record<string, number> = {};
  for (const name of readdirSync(directory)) {
    const path = join(directory, name);
    const relative = join(prefix, name);
    const stat = lstatSync(path);
    entries[relative] = stat.isFile() ? stat.size : -1;
    if (stat.isDirectory()) Object.assign(entries, sizes(path, relative));
  }
  return entries;
}

test("P1, P2, P4 and P5 heavy-runs previews narrow candidates and preserves receipts on apply", () => {
  const { s, add, sized, prune, call } = fixture();
  try {
    add("closed", "CLOSED");
    add("alias", "CLOSED");
    add("open", "OPEN");
    add("cancelled", "CANCELLED");
    add("abandoned", "ABANDONED");
    add("handoff", "HANDED_OFF");
    const scope = runs + "/closed";
    const clone = scope + "/reports/nested/clone";
    const dependencies = scope + "/reports/nested/node_modules";
    const boundary = scope + "/boundary";
    const narrow = scope + "/narrow";
    const source = join(s.root, "origin");
    s.privateFile("../origin/tracked.txt", "fixture");
    s.git(source, "init", "-b", "main");
    s.git(
      source,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "add",
      "--",
      "tracked.txt",
    );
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
    s.privateFile(scope + "/reports/nested/stage.log", "nested log");
    s.git(s.work, "clone", "--no-hardlinks", source, join(s.work, clone));
    const report = s.privateFile(clone + "/report.md", "clone report");
    const extracted = scope + "/reports/archived.md";
    s.privateFile(extracted, s.read(clone + "/report.md"));
    s.privateFile(dependencies + "/fixture/index.js", "module");
    const external = s.privateFile("sentinel.txt", "external contents");
    sized(scope + "/large-top-level.bin", threshold);
    symlinkSync(external, join(s.work, dependencies, "linked-file"));
    symlinkSync(source, join(s.work, clone, "linked-directory"));
    const alias = join(s.work, runs, "alias");
    rmSync(alias, { recursive: true });
    symlinkSync(join(s.work, scope), alias);
    symlinkSync(source, join(s.work, scope, "linked-directory"));
    sized(boundary + "/sample.bin", threshold);
    sized(narrow + "/sample.bin", threshold - 1);
    sized(scope + "/mixed/sample.bin", threshold);
    s.privateFile(scope + "/mixed/receipt.md", "receipt");
    sized(scope + "/uncertain/sample.bin", threshold);
    symlinkSync(source, join(s.work, scope, "uncertain", "unknown"));
    for (const id of ["open", "cancelled", "abandoned", "handoff", "unknown"]) {
      s.privateFile(`${runs}/${id}/node_modules/fixture.txt`, id);
    }
    const kept = {
      [scope + "/memory.md"]: "memory",
      [scope + "/standalone.bin"]: "keep top-level file",
      [scope + "/reports/nested/stage.log"]: "nested log",
      [scope + "/reports/stage.log"]: "stage log",
      [scope + "/mixed/receipt.md"]: "receipt",
      [extracted]: "clone report",
    };
    for (const [path, value] of Object.entries(kept)) s.privateFile(path, value);
    const original = sizes(join(s.work, runs));
    const terminalCandidates = ["cancelled", "abandoned"].map((id) => runs + "/" + id + "/node_modules");
    const candidates = [boundary, clone, dependencies, ...terminalCandidates].sort();
    const estimated = [clone, dependencies, boundary, ...terminalCandidates]
      .flatMap((path) => Object.values(sizes(join(s.work, path))))
      .reduce((sum, size) => sum + Math.max(size, 0), 0);
    const help = s.ok([s.forge, "ledger", "prune", "--help"]);
    expect(help).toContain("--heavy-runs");
    for (const mode of [["--before", "4"], ["--runs-only"], ["--audit-traces-only"]]) {
      const result = call("prune", "--heavy-runs", ...mode, "--apply");
      expect(result.code, result.out + result.err).not.toBe(0);
      expect(result.out + result.err).toContain("--heavy-runs");
    }
    const preview = prune();
    expect(preview.candidates.sort()).toEqual(candidates);
    expect(preview).toMatchObject({ deleted: [], failed: [], estimated_bytes: estimated, deleted_bytes: 0 });
    expect(preview.retained).toEqual(
      expect.arrayContaining([narrow, scope + "/mixed", scope + "/uncertain"]),
    );
    for (const id of ["open", "handoff", "unknown"]) {
      expect(preview.retained).toContain(runs + "/" + id);
      expect(preview.retained).not.toContain(runs + "/" + id + "/node_modules");
    }
    expect(sizes(join(s.work, runs))).toEqual(original);
    expect(existsSync(report)).toBe(true);
    for (const [path, contents] of Object.entries(kept)) expect(s.read(path)).toBe(contents);
    expect(s.read("sentinel.txt")).toBe("external contents");

    const applied = prune("--apply");
    expect(applied.candidates.sort()).toEqual(candidates);
    expect(applied.deleted.sort()).toEqual(candidates);
    expect(applied).toMatchObject({ failed: [], estimated_bytes: estimated, deleted_bytes: estimated });
    expect(applied.retained).toEqual(preview.retained);
    for (const path of candidates) expect(existsSync(join(s.work, path))).toBe(false);
    for (const [path, contents] of Object.entries(kept)) expect(s.read(path)).toBe(contents);
    for (const id of ["open", "handoff", "unknown"]) {
      expect(s.read(`${runs}/${id}/node_modules/fixture.txt`)).toBe(id);
    }
    for (const path of [narrow, scope + "/mixed", scope + "/uncertain"]) {
      expect(lstatSync(join(s.work, path, "sample.bin")).size).toBe(
        path === narrow ? threshold - 1 : threshold,
      );
    }
    expect(lstatSync(join(s.work, runs, "alias")).isSymbolicLink()).toBe(true);
    expect(lstatSync(join(s.work, scope, "linked-directory")).isSymbolicLink()).toBe(true);
    expect(s.read("sentinel.txt")).toBe("external contents");
    expect(readFileSync(join(source, "tracked.txt"), "utf8")).toBe("fixture");
    expect(lstatSync(join(s.work, scope, "large-top-level.bin")).size).toBe(threshold);
    expect(prune("--apply")).toMatchObject({ candidates: [], deleted: [], failed: [], deleted_bytes: 0 });
  } finally {
    s.cleanup();
  }
}, 30_000);

test("P3 a failed heavy-runs candidate is reported and remains retryable", () => {
  const { s, add, prune, call } = fixture();
  try {
    add("closed", "ABANDONED");
    const scope = runs + "/closed";
    const locked = scope + "/locked/node_modules";
    const removable = scope + "/node_modules";
    s.privateFile(locked + "/sample", "first");
    s.privateFile(removable + "/sample", "second");
    s.privateFile(scope + "/memory.md", "keep");
    const parent = join(s.work, scope, "locked");
    // POSIX directory write protection faults only the selected subtree.
    expect(process.getuid?.()).not.toBe(0);
    chmodSync(parent, 0o555);
    try {
      const result = call("prune", "--heavy-runs", "--apply");
      expect(result.code, result.out + result.err).not.toBe(0);
      expect(JSON.parse(result.out)).toMatchObject({
        failed: [locked],
        deleted: [removable],
        deleted_bytes: "second".length,
        estimated_bytes: "firstsecond".length,
      });
      expect(s.read(locked + "/sample")).toBe("first");
      expect(s.read(scope + "/memory.md")).toBe("keep");
    } finally {
      chmodSync(parent, 0o755);
    }
    expect(prune("--apply")).toMatchObject({ deleted: [locked], failed: [], deleted_bytes: "first".length });
    expect(prune("--apply")).toMatchObject({ deleted: [], failed: [], deleted_bytes: 0 });
    expect(s.read(scope + "/memory.md")).toBe("keep");
  } finally {
    s.cleanup();
  }
}, 30_000);

test("P4 doctor warns above 1 GiB and separates OPEN from the five largest terminal runs", () => {
  const { s, add, sized } = fixture();
  try {
    for (let rank = 1; rank <= 6; rank++) {
      const id = "terminal-" + rank;
      add(id, rank === 5 ? "CANCELLED" : rank === 4 ? "ABANDONED" : "CLOSED");
      sized(`${runs}/${id}/data`, rank * mib);
    }
    add("largest-open", "OPEN");
    sized(runs + "/unknown/data", 8 * mib);
    const baselineBytes = Object.values(sizes(join(s.work, runs))).reduce(
      (sum, size) => sum + Math.max(size, 0),
      0,
    );
    const remaining = gib - baselineBytes;
    sized(runs + "/largest-open/data", remaining);
    const doctor = () => JSON.parse(s.ok([s.forge, "doctor", ".", "--json"]));
    const exact = sizes(join(s.work, runs));
    const normal = doctor();
    expect(normal.ok).toBe(true);
    expect(normal.issues.find((issue: { check: string }) => issue.check === "runs")).toBeUndefined();
    expect(sizes(join(s.work, runs))).toEqual(exact);
    sized(runs + "/largest-open/data", remaining + 1);
    const above = sizes(join(s.work, runs));
    const warning = doctor();
    expect(warning.ok).toBe(true);
    const issue = warning.issues.find((issue: { check: string }) => issue.check === "runs");
    expect(issue.level.toLowerCase()).toBe("warn");
    expect(issue.message).toContain("forge ledger prune --heavy-runs");
    expect(issue.message.match(/terminal-\d/g)).toEqual([
      "terminal-6",
      "terminal-5",
      "terminal-4",
      "terminal-3",
      "terminal-2",
    ]);
    expect(
      issue.message.split("Largest terminal tasks (CLOSED, CANCELLED, ABANDONED):")[1].split(".")[0],
    ).not.toContain("largest-open");
    expect(issue.message.split("Largest OPEN tasks:")[1]).toContain("largest-open");
    expect(issue.message).not.toContain("unknown");
    expect(sizes(join(s.work, runs))).toEqual(above);
  } finally {
    s.cleanup();
  }
}, 30_000);
