import { Database } from "bun:sqlite";
import { appendFileSync, readFileSync } from "node:fs";
import * as fs from "node:fs";
import { spyOn } from "bun:test";

const path = process.env.FORGE_FIXTURE_BACKGROUND_OBSERVATIONS!;
const kind = process.env.FORGE_FIXTURE_BACKGROUND_KIND!;
const log = (type: string, value: unknown) => appendFileSync(path, JSON.stringify({ type, value }) + "\n");

if (kind === "sql") {
  const query = Database.prototype.query;
  Database.prototype.query = function (this: Database, sql: string) {
    log("sql", {
      sql,
      filename: this.filename,
      watcher: new Error().stack?.includes("/realtime/ledger-watcher.ts:") ?? false,
    });
    return Reflect.apply(query, this, [sql]) as ReturnType<Database["query"]>;
  } as typeof query;
  const close = Database.prototype.close;
  Database.prototype.close = function (this: Database, ...args: Parameters<Database["close"]>) {
    if (this.filename.endsWith("/ledger.sqlite")) {
      let readonly = false;
      try {
        Reflect.apply(query, this, ["UPDATE tasks SET title=title WHERE 0"]).run();
      } catch (error) {
        readonly = /^SQLITE_READONLY/.test((error as { code?: string }).code ?? "");
      }
      log("close", {
        filename: this.filename,
        watcher: new Error().stack?.includes("/realtime/ledger-watcher.ts:") ?? false,
        inTransaction: this.inTransaction,
        readonly,
        timeout: (Reflect.apply(query, this, ["PRAGMA busy_timeout"]).get() as { timeout?: number } | null)
          ?.timeout,
      });
    }
    Reflect.apply(close, this, args);
  };
} else if (kind === "closed") {
  for (const name of [
    "accessSync",
    "existsSync",
    "lstatSync",
    "openSync",
    "readFileSync",
    "readdirSync",
    "statSync",
  ] as const) {
    const original = fs[name];
    spyOn(fs, name).mockImplementation(((...args: Parameters<typeof original>) => {
      if (typeof args[0] === "string") {
        const calls = new Error().stack?.split("\n").slice(2, 10).join("\n") ?? "";
        log("file", [name, args[0], calls]);
      }
      return Reflect.apply(original, fs, args);
    }) as typeof original);
  }
}

if (kind === "closed" || kind === "sql") {
  Bun.plugin({
    name: "Fixture background call observations",
    setup(build) {
      build.onLoad(
        { filter: /\/src\/ledger\/(?:readiness\/(?:readiness|readiness-checkout)|base\/chain-check)\.ts$/ },
        ({ path: modulePath }) => {
          const source = readFileSync(modulePath, "utf8");
          const report = (type: string) =>
            `require("node:fs").appendFileSync(${JSON.stringify(path)}, JSON.stringify({type:${JSON.stringify(type)},value:null})+"\\n");`;
          return {
            loader: "ts",
            contents: source
              .replace(/(export function inspectReadiness\([^\n]+\)\s*\{)/, "$1\n" + report("inspect"))
              .replace(/(export function readinessCheckout\([^\n]+\)\s*\{)/, "$1\n" + report("mount"))
              .replace(
                "// Consistent read snapshot prevents false tip mismatch during concurrent writes.",
                `require("node:fs").appendFileSync(${JSON.stringify(path)}, JSON.stringify({type:"verify",value:task_id})+"\\n");\n// Consistent read snapshot prevents false tip mismatch during concurrent writes."`,
              ),
          };
        },
      );
    },
  });
}

if (kind === "cost" || kind === "patch") {
  if (kind === "cost") Date.now = () => Number(process.env.FORGE_FIXTURE_BACKGROUND_CLOCK);
  Bun.plugin({
    name: "Fixture cost and patch observations",
    setup(build) {
      build.onLoad(
        {
          filter:
            kind === "cost"
              ? /\/src\/instance-registry\/response-redaction\.ts$/
              : /\/src\/ui\/changes\/patch-cache\.ts$/,
        },
        ({ path: modulePath }) => {
          const source = readFileSync(modulePath, "utf8");
          const record = (type: string, value: string) =>
            `require("node:fs").appendFileSync(${JSON.stringify(path)}, JSON.stringify({type:${JSON.stringify(type)},value:${value}})+"\\n");`;
          return {
            loader: "ts",
            contents:
              kind === "cost"
                ? source.replace(
                    "export function redactUiValue(value: unknown, maskText?: TextMask): unknown {",
                    `export function redactUiValue(value: unknown, maskText?: TextMask): unknown {
              if (value && typeof value === "object" && value.task_id === "large-report" && "coverage" in value) { ${record("redaction", "value")} }`,
                  )
                : source.replace(
                    "set(key: string, value: T): void {",
                    "set(key: string, value: T): void {\n" + record("patch", "[key,value]"),
                  ),
          };
        },
      );
    },
  });
}
