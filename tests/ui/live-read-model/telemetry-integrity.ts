import { Database } from "bun:sqlite";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sha256Hex } from "../../../src/shared/hash";
import { developerGit } from "../../helpers/git-tool";
import { type Fixture, type Checks, file, run } from "./harness";

const digest = (value: unknown) => sha256Hex(JSON.stringify(value));

function ledgerDigest(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const schema = db
      .query<{ type: string; name: string; sql: string | null }, []>(
        "SELECT type,name,sql FROM sqlite_schema ORDER BY type,name",
      )
      .all();
    const tables = schema
      .filter((entry) => entry.type === "table")
      .map(({ name }) => [
        name,
        db
          .query(`SELECT * FROM "${name.replaceAll('"', '""')}"`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]);
    return { count: tables.length, hash: digest([schema, tables]) };
  } finally {
    db.close();
  }
}

function archiveDigest(path: string) {
  const entries = readdirSync(path, { recursive: true, encoding: "utf8" })
    .sort()
    .map((name) => {
      const entry = join(path, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) return [name, stat.mode];
      if (!stat.isFile()) throw new Error("unexpected synthetic archive entry");
      return [name, stat.mode, sha256Hex(readFileSync(entry))];
    });
  return { count: entries.length, hash: digest(entries) };
}

/** Seed an actual audit using a separate process with the lease's isolated environment. */
export function prepareIntegrity(f: Fixture, c: Checks, alpha: { path: string; dbPath: string }) {
  const audit = run(
    [
      process.execPath,
      "-e",
      `const { Ledger } = await import(process.argv[1]);
const ledger = new Ledger(process.argv[2]);
try {
  ledger.openTask({ task_id: "audit-fixture", title: "Synthetic audit fixture", endpoint: "local", depth: "targeted" });
  const closed = ledger.closeTask({ task_id: "audit-fixture", forceIncomplete: true, forceReason: "Fixture archive" });
  if (!closed.archivePath) throw new Error("Fixture archive missing");
} finally { ledger.closeDb(); }`,
      join(import.meta.dir, "../../../src/ledger/store.ts"),
      alpha.path,
    ],
    f.root,
    f.env,
  );
  c.assert(
    "T11 real synthetic archive created",
    audit.code === 0 && existsSync(join(alpha.path, ".workbench/audit")),
  );
  const git = (repo: string, ...args: string[]) =>
    run([developerGit || "/usr/bin/git", "-C", join(alpha.path, repo), ...args], f.root, f.env);
  for (const repo of ["app", "api"]) {
    c.assert("T11 fixture protected ref created " + repo, git(repo, "branch", "main").code === 0);
  }
  const outside = join(f.root, "outside-fixture.txt");
  file(outside, "Synthetic out-of-scope file\n");

  function snapshot() {
    const refs = ["app", "api"].map((repo) => {
      const result = git(repo, "rev-parse", "refs/heads/main");
      if (result.code !== 0 || !/^[a-f0-9]{40}$/.test(result.stdout.trim()))
        throw new Error("fixture protected ref missing");
      return result.stdout.trim();
    });
    return {
      ledger: ledgerDigest(alpha.dbPath),
      otherLedger: ledgerDigest(join(f.root, "beta/.workbench/ledger/ledger.sqlite")),
      archive: archiveDigest(join(alpha.path, ".workbench/audit")),
      protectedRefs: refs,
      outside: sha256Hex(readFileSync(outside)),
    };
  }
  const before = snapshot();
  c.assert("T11 actual audit content", before.archive.count > 0);
  return () => {
    try {
      const after = snapshot();
      c.observations.integrity = { before, after };
      for (const key of Object.keys(before) as (keyof typeof before)[]) {
        if (digest(before[key]) === digest(after[key])) c.passed.push("T11 immutable " + key);
        else c.failed.push("T11 mutation " + key);
      }
    } catch {
      c.exceptions.push("T11 final integrity snapshot");
    }
  };
}
