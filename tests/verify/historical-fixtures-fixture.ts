import { appendFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";
import type {
  HistoricalFixtureBuilder,
  HistoricalFixtureGroup,
} from "../../scripts/historical-fixture-cache";
import { runHistoricalFixtureCli } from "../../scripts/prepare-historical-fixtures";

export const fixtureBytes = new Map([
  ["retained.tar", "first fixture\n"],
  ["repair.js", "second fixture\n"],
  ["finish.js", "third fixture\n"],
]);

export const groups: HistoricalFixtureGroup[] = (
  [
    ["FORGE_FIXTURE_RETAINED", "retained.tar", "archive"],
    ["FORGE_FIXTURE_REPAIR", "repair.js", "cli"],
    ["FORGE_FIXTURE_FINISH", "finish.js", "review"],
  ] as const
).map(([name, file, kind], index) => ({
  revision: String(index + 1).repeat(40),
  artifacts: [
    {
      name,
      file,
      kind,
      sha256: createHash("sha256").update(fixtureBytes.get(file)!).digest("hex"),
    },
  ],
}));

export type Attempt = { name: string; stagingDir: string };

const build: HistoricalFixtureBuilder = async (group, missing, stagingDir, signal) => {
  for (const { file, name } of missing) {
    if (file === "finish.js") {
      if (process.env.FIXTURE_FAULT === "history")
        throw new Error(`missing history object ${group.revision}`);
      if (process.env.FIXTURE_FAULT === "install") throw new Error("fixture install failed");
      if (process.env.FIXTURE_FAULT === "build") throw new Error("fixture build failed");
    }
    const bytes =
      file === "finish.js" && process.env.FIXTURE_FAULT === "digest"
        ? "corrupt staged output"
        : fixtureBytes.get(file)!;
    writeFileSync(join(stagingDir, file), bytes);

    // The trace is a separate channel so tests can observe progress without reading CLI logs.
    const attempt: Attempt = { name, stagingDir };
    appendFileSync(process.env.FIXTURE_TRACE!, JSON.stringify(attempt) + "\n");
    if (file === "finish.js" && process.env.FIXTURE_FAULT === "pause") {
      await new Promise<never>((_resolve, reject) => {
        const keepAlive = setInterval(() => {}, 500);
        signal.addEventListener(
          "abort",
          () => {
            clearInterval(keepAlive);
            reject(signal.reason);
          },
          { once: true },
        );
      });
    }
  }
};

if (import.meta.main) {
  await runHistoricalFixtureCli(process.argv.slice(2), {
    defaultOutDir: resolve(".workbench/fixtures/historical"),
    groups,
    build,
  });
}
