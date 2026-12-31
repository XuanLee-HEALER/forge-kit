import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

type Observation = { type: string; value: unknown };

/** Observe actual IPC workers with a test-only preload; all responses use the real production code. */
export function backgroundObservation(kind: "sql" | "closed" | "cost" | "patch", clock?: number) {
  const root = mkdtempSync(join(tmpdir(), "forge-background-observation-"));
  const log = join(root, "observations.jsonl");
  let offset = 0;
  function entries() {
    if (!existsSync(log)) return [];
    const text = readFileSync(log, "utf8");
    return text
      .slice(0, text.lastIndexOf("\n") + 1)
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Observation);
  }
  const spawn = Bun.spawn;
  Bun.spawn = ((...args: Parameters<typeof Bun.spawn>) => {
    const [argv, options] = args;
    if (Array.isArray(argv) && argv.some((arg) => arg.endsWith("/src/ui/http/server.ts"))) {
      return Reflect.apply(spawn, Bun, [
        [argv[0], "--preload", join(import.meta.dir, "background-observation-preload.ts"), ...argv.slice(1)],
        {
          ...(options as object | undefined),
          env: {
            ...process.env,
            ...(options as { env?: NodeJS.ProcessEnv } | undefined)?.env,
            FORGE_FIXTURE_BACKGROUND_OBSERVATIONS: log,
            FORGE_FIXTURE_BACKGROUND_KIND: kind,
            ...(clock === undefined ? {} : { FORGE_FIXTURE_BACKGROUND_CLOCK: String(clock) }),
          },
        },
      ]);
    }
    return Reflect.apply(spawn, Bun, args);
  }) as typeof Bun.spawn;
  return {
    reset() {
      offset = entries().length;
    },
    read<T>(type: string): T[] {
      return entries()
        .slice(offset)
        .filter((entry) => entry.type === type)
        .map((entry) => entry.value as T);
    },
    restore() {
      Bun.spawn = spawn;
      rmSync(root, { force: true, recursive: true });
    },
  };
}
