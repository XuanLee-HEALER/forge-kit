import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as probe from "./wal-readonly-probe-fs";

// Bind only the isolated worker's production FS imports to the exact WAL-state failure.
Bun.plugin({
  name: "WAL-state failure fixture",
  setup(build) {
    build.onLoad({ filter: /\/src\/.*\.ts$/ }, ({ path }) => ({
      loader: "ts",
      contents: readFileSync(path, "utf8").replaceAll(
        '"node:fs"',
        JSON.stringify(join(import.meta.dir, "wal-readonly-probe-fs.ts")),
      ),
    }));
  },
});
const { Ledger } = await import("../../src/ledger/ledger");
let rejected = false;
try {
  const reader = new Ledger(process.argv[2], { readonly: true });
  try {
    reader.listOpenTasks();
  } finally {
    reader.closeDb();
  }
} catch (error) {
  rejected = (error as NodeJS.ErrnoException).code === "EIO";
}
console.log(JSON.stringify({ rejected, attempts: probe.attempts }));
