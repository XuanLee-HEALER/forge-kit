import { expect } from "bun:test";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

const secret = "SYNTHETIC_BODY_DO_NOT_PRINT";
export const body = [secret, ...Array.from({ length: 30 }, (_, i) => `line ${i}`)].join("\n") + "\n";
export const edit = (line: number, value: string) => body.replace(`line ${line}\n`, `${value}\n`);

type Count = { added: number | null; deleted: number | null };
type Result = {
  verdict: string;
  ours_files: string[];
  theirs_files: string[];
  conflict_files: string[];
  overlap_files: string[];
  disjoint_theirs_files: string[];
  affected_stages: string[];
  unaffected_stages: string[];
  scoping_context: null | {
    conflict_files: string[];
    overlap_files: string[];
    files: { path: string; ours: Count; theirs: Count }[];
  };
};

/** Exact file-set and bytes fingerprint, without invoking index-refreshing Git commands. */
function fingerprint(root: string) {
  const entries: [string, string][] = [];
  const walk = (prefix: string) => {
    for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
      const path = join(prefix, entry.name);
      if (entry.isDirectory()) {
        entries.push([path, "directory"]);
        walk(path);
      } else if (!path.endsWith("-shm")) {
        // SQLite shared-memory is transient reader locking state; durable DB and WAL bytes are covered.
        entries.push([
          path,
          createHash("sha256")
            .update(readFileSync(join(root, path)))
            .digest("hex"),
        ]);
      }
    }
  };
  walk("");
  return entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

export function driftFixture(initial: Record<string, string> = { "shared.txt": body }, names = ["app"]) {
  const s = sandbox();
  const dir = join(s.work, "app");
  const tmp = join(s.root, "isolation");
  mkdirSync(tmp);
  s.env.TMPDIR = tmp;
  s.env.FORGE_WORKBENCH_ROOT = s.work;
  const configure = (extensions = {}) =>
    s.privateFile(".workbench/workbench.yaml", stringify({ repos: names, extensions }));
  configure();
  for (const name of ["models.toml", "ship-policy.yaml"]) {
    copyFileSync(join(kit, "templates", name), join(s.work, ".workbench", name));
  }
  const git = (...args: string[]) => s.git(dir, ...args).trim();
  const write = (files: Record<string, string>) => {
    for (const [path, bytes] of Object.entries(files)) writeFileSync(join(dir, path), bytes);
  };
  const commit = (files: Record<string, string> = {}) => {
    write(files);
    git("add", "-A");
    git("commit", "--allow-empty", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  mkdirSync(dir);
  git("init", "-b", "main");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "user.name", "Fixture");
  const base = commit({ ...initial, "dirty.txt": "base\n" });
  const dirty = () => {
    write({ "dirty.txt": "staged\n" });
    git("add", "dirty.txt");
    write({ "dirty.txt": "unstaged\n", "untracked.txt": "untracked\n" });
  };
  const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  const run = (...args: string[]) => {
    const before = fingerprint(s.work);
    const temporaryBefore = fingerprint(tmp);
    const r = s.run([process.execPath, join(kit, "src/bin/cli.ts"), "git", "drift", ...args], dir);
    const after = fingerprint(s.work);
    const temporaryAfter = fingerprint(tmp);
    expect(after).toEqual(before);
    expect(temporaryAfter).toEqual(temporaryBefore);
    expect(r.out + r.err).not.toContain(secret);
    const evidence = process.env.FORGE_DRIFT_TEST_EVIDENCE;
    if (evidence)
      appendFileSync(
        evidence,
        JSON.stringify({
          args,
          exitCode: r.code,
          stdout: r.out,
          stderr: r.err,
          before: digest(before),
          after: digest(after),
          temporaryBefore: digest(temporaryBefore),
          temporaryAfter: digest(temporaryAfter),
        }) + "\n",
      );
    return r;
  };
  const analyze = (ours: string, target: string, verdict: string, ...args: string[]) => {
    const command = ["--ours", ours, "--target", target, "--json", ...args];
    const r = run(...command);
    expect(r.code, r.err).toBe(0);
    expect(r.err).toBe("");
    const result: Result = JSON.parse(r.out);
    expect(result.verdict).toBe(verdict);
    const strict = run(...command, "--strict");
    expect(strict.code, strict.err).toBe(verdict === "benign_drift" ? 0 : 2);
    expect(strict.err).toBe("");
    expect(JSON.parse(strict.out)).toEqual(result);
    for (const key of [
      "ours_files",
      "theirs_files",
      "overlap_files",
      "conflict_files",
      "disjoint_theirs_files",
    ] as const) {
      expect(result[key]).toEqual([...new Set(result[key])].sort());
      for (const path of result[key]) expect(path.startsWith("/")).toBe(false);
    }
    const { ours_files: a, theirs_files: b, conflict_files: c } = result;
    expect(result.overlap_files).toEqual(a.filter((path) => b.includes(path) && !c.includes(path)));
    expect(result.disjoint_theirs_files).toEqual(b.filter((path) => !a.includes(path) && !c.includes(path)));
    expect(Array.isArray(result.affected_stages)).toBe(true);
    expect(Array.isArray(result.unaffected_stages)).toBe(true);
    if (verdict === "benign_drift" || verdict === "not_ancestor") expect(result.scoping_context).toBeNull();
    else {
      expect(result.scoping_context?.conflict_files).toEqual(c);
      expect(result.scoping_context?.overlap_files).toEqual(result.overlap_files);
      expect(result.scoping_context?.files.map((file) => file.path)).toEqual(
        [...new Set([...c, ...result.overlap_files])].sort(),
      );
    }
    return result;
  };
  const invalid = (...args: string[]) => {
    const r = run(...args, "--json");
    expect(r.code).not.toBe(0);
    expect(r.err.trim().length).toBeGreaterThan(0);
    expect(r.out).toBe("");
    return r.err;
  };
  const verifyGitMerge = (ours: string, target: string, conflict: string[], associated: string[] = []) => {
    const oracle = join(s.root, "merge-oracle");
    s.ok(["git", "clone", "--bare", "--shared", dir, oracle]);
    const result = s.run([
      "git",
      "-C",
      oracle,
      "merge-tree",
      "--write-tree",
      "--name-only",
      "-z",
      "--messages",
      ours,
      target,
    ]);
    expect(result.code).toBe(conflict.length ? 1 : 0);
    const fields = result.out.split("\0");
    const separator = fields.indexOf("", 1);
    expect(separator).toBeGreaterThan(0);
    expect(fields.slice(1, separator).sort()).toEqual(conflict.sort());
    for (const path of associated) expect(fields.slice(separator + 1)).toContain(path);
    rmSync(oracle, { recursive: true, force: true });
  };
  const integrate = ["--mode", "integrate"];
  const counts = (from: string, to: string) => {
    const raw = Bun.spawnSync(
      ["git", "--attr-source=" + to, "-C", dir, "diff", "--numstat", "-z", "--no-renames", from, to, "--"],
      { env: s.env },
    );
    expect(raw.exitCode).toBe(0);
    return new Map(
      raw.stdout
        .toString()
        .split("\0")
        .filter(Boolean)
        .map((record) => {
          const [added, deleted, ...name] = record.split("\t");
          const number = (v: string) => (v === "-" ? null : Number(v));
          return [name.join("\t"), { added: number(added), deleted: number(deleted) }];
        }),
    );
  };
  const checkCounts = (result: Result, leftBase: string, ours: string, rightBase: string, target: string) => {
    const left = counts(leftBase, ours);
    const right = counts(rightBase, target);
    const zero = { added: 0, deleted: 0 };
    for (const file of result.scoping_context?.files ?? []) {
      expect(file.ours).toEqual(left.get(file.path) ?? zero);
      expect(file.theirs).toEqual(right.get(file.path) ?? zero);
    }
  };
  return {
    s,
    dir,
    git,
    base,
    commit,
    dirty,
    configure,
    run,
    invalid,
    analyze,
    integrate,
    checkCounts,
    verifyGitMerge,
    write,
  };
}
