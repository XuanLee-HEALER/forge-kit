import { Database, type SQLQueryBindings } from "bun:sqlite";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.FORGE_FIXTURE_CACHE_PROBE!;
const log = (type: string, value: unknown) =>
  appendFileSync(join(root, "observations.jsonl"), JSON.stringify({ type, value }) + "\n");

const original = Bun.spawnSync;
let index = 0;
Bun.spawnSync = ((...args: Parameters<typeof Bun.spawnSync>) => {
  const [argv] = args;
  if (Array.isArray(argv) && argv[0] === "git") {
    log("git", argv);
    if (process.env.FORGE_FIXTURE_CACHE_BARRIER === "1") {
      const key = process.pid + "-" + ++index;
      log("barrier", { key, argv });
      const deadline = Date.now() + 8000;
      while (!existsSync(join(root, key))) {
        if (Date.now() >= deadline) throw new Error("Fixture Git barrier expired");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      }
    }
    return Reflect.apply(original, Bun, [
      [process.env.FORGE_FIXTURE_GIT || "/usr/bin/git", ...argv.slice(1)],
      ...args.slice(1),
    ]);
  }
  return Reflect.apply(original, Bun, args);
}) as typeof Bun.spawnSync;

const query = Database.prototype.query;
Database.prototype.query = function <T, P extends SQLQueryBindings | SQLQueryBindings[]>(
  this: Database,
  sql: string,
) {
  log("sql", sql);
  const statement = (query<T, P>).call(this, sql);
  if (sql.includes("'SPEC_FROZEN', 'SPEC_AMENDED'")) {
    const all = statement.all.bind(statement);
    statement.all = ((...args: Parameters<typeof statement.all>) => {
      log("replay", args[0]);
      return all(...args);
    }) as typeof statement.all;
  }
  return statement;
};

Bun.plugin({
  name: "Fixture document digest probe",
  setup(build) {
    build.onLoad({ filter: /\/src\/shared\/hash\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replace(
        "export function sha256File(path: string): string | null {",
        `export function sha256File(path: string): string | null {
          require("node:fs").appendFileSync(${JSON.stringify(join(root, "observations.jsonl"))}, JSON.stringify({type:"document",value:path})+"\\n");`,
      ),
    }));
  },
});
