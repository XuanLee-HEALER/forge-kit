import { truncateSync } from "node:fs";
import { parse, stringify } from "yaml";
import { Ledger } from "../../src/ledger/ledger";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

export const mib = 1024 ** 2;
export const runs = ".workbench/runs";
export const configPath = ".workbench/workbench.yaml";

export function withCleanupFixture(use: (f: ReturnType<typeof fixture>) => void) {
  const s = sandbox(process.env.FORGE_TEST_PREBUILT_CLI === "1" ? join(kit, "dist/cli.js") : undefined);
  try {
    s.fresh();
    use(fixture(s));
  } finally {
    s.cleanup();
  }
}

function fixture(s: ReturnType<typeof sandbox>) {
  // Restore the complete generated configuration after each variant.
  const baseline = s.read(configPath);
  const configure = (extensions: Record<string, unknown>, repos?: string[]) =>
    s.privateFile(configPath, stringify({ ...parse(baseline), ...(repos ? { repos } : {}), extensions }));
  const call = (...args: string[]) => s.run([s.forge, ...args]);
  const json = (...args: string[]) => JSON.parse(s.ok([s.forge, ...args]));
  const ledger = (...args: string[]) => json("ledger", ...args);
  const open = (id: string, ...args: string[]) =>
    ledger("open", "--id", id, "--title", id, "--endpoint", "investigation", ...args);
  const close = (id: string) => ledger("close", id, "--no-archive");
  const sized = (path: string, bytes: number) => truncateSync(s.privateFile(path, ""), bytes);
  const prune = (...args: string[]) => ledger("prune", "--heavy-runs", ...args);
  const snapshot = () => {
    const db = new Ledger(s.work);
    try {
      return {
        events: db.db.query("SELECT * FROM events ORDER BY id").all(),
        tasks: db.db.query("SELECT * FROM tasks ORDER BY task_id").all(),
      };
    } finally {
      db.closeDb();
    }
  };
  return { s, configure, call, json, ledger, open, close, sized, prune, snapshot };
}
