import { readFileSync } from "node:fs";
import { join } from "node:path";
import { enabled, observe } from "./refresh-io-probe";

const fsProbe = JSON.stringify(join(import.meta.dir, "refresh-io-probe.ts"));
// Bun's node:fs bindings are immutable. Redirect imports before linking and
// forward to the native operations so the process still exercises the real entry.
Bun.plugin({
  name: "Audit refresh fixture observation",
  setup(build) {
    build.onLoad(
      {
        filter:
          /\/src\/(?:audit|hooks|ui|shared|ledger\/(?:archive|archive-facts|cost|cost-facts|rollout|trace)|rollout|hook-protocol)\/.*\.ts$/,
      },
      ({ path }) => {
        let contents = readFileSync(path, "utf8")
          .replaceAll('"node:fs"', fsProbe)
          .replaceAll('"bun:sqlite"', fsProbe)
          .replaceAll(
            'import { spawnSync } from "node:child_process"',
            `import { spawnHook as spawnSync } from ${fsProbe}`,
          );
        if (path.endsWith("/src/ui/audit-refresh.ts"))
          contents += `\nimport { uiRefreshClock as Date } from ${fsProbe};\n`;
        if (path.endsWith("/src/rollout/refresh-budget.ts"))
          contents += `\nimport { refreshBudgetClock as Date } from ${fsProbe};\n`;
        return { loader: "ts", contents };
      },
    );
  },
});

const launch = Bun.spawn;
const launchSync = Bun.spawnSync;
let launches = 0;
Bun.spawn = ((argv, options) => {
  if (!Array.isArray(argv) || !argv.includes("internal-audit-refresh")) return launch(argv, options);
  const launchId = process.pid + ":" + ++launches;
  observe("launch", {
    launchId,
    argv,
    now: Date.now(),
    detached: options?.detached,
    streams: [options?.stdin, options?.stdout, options?.stderr],
  });
  if (enabled("fail-start")) throw new Error("Synthetic refresh worker startup failure");
  const child = launch(argv, {
    ...options,
    env: { ...process.env, ...options?.env, FORGE_FIXTURE_REFRESH_KIND: "background" },
  });
  observe("child", { launchId, child: child.pid });
  const unref = child.unref.bind(child);
  child.unref = () => {
    const result = unref();
    observe("unref", { launchId, child: child.pid });
    return result;
  };
  return child;
}) as typeof launch;

Bun.spawnSync = ((argv, options) => {
  if (!Array.isArray(argv) || !argv.includes("internal-audit-refresh")) return launchSync(argv, options);
  observe("sync-launch", { argv, timeout: options?.timeout });
  const result = launchSync(argv, {
    ...options,
    env: { ...process.env, ...options?.env, FORGE_FIXTURE_REFRESH_KIND: "sync" },
  });
  observe("sync-result", { signal: result.signalCode, exitCode: result.exitCode });
  return result;
}) as typeof launchSync;
