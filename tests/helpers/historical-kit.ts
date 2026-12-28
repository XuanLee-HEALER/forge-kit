import { expect } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { bundles, type HistoricalVersion, releases } from "../../scripts/historical-fixture-releases";
import { runDocsBuild } from "./docs-build";
import { kit, type Sandbox } from "./sandbox";

// Capture the dependency cache before individual fixtures switch HOME.
const defaultInstallCache = join(process.env.HOME!, ".bun/install/cache");

export type { HistoricalVersion } from "../../scripts/historical-fixture-releases";
export const digest = (path: string) =>
  new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex");

export function historicalKit(s: Sandbox, version: HistoricalVersion) {
  const [revision, sha] = releases[version];
  const old = join(s.root, version);
  const tar = old + ".tar";
  mkdirSync(old);
  const prefix = "FORGE_V" + version.replaceAll(".", "");
  const supplied = process.env[version === "0.5.0" ? "FORGE_V05_TEST_ARCHIVE" : prefix + "_TEST_ARCHIVE"];
  if (supplied !== undefined) copyFileSync(supplied, tar);
  else
    s.ok([
      "git",
      "-C",
      kit,
      "--no-replace-objects",
      "-c",
      "core.attributesFile=/dev/null",
      "-c",
      "tar.umask=0002",
      "archive",
      "--format=tar",
      "--output",
      tar,
      revision,
    ]);
  expect(digest(tar)).toBe(sha);
  s.ok(["tar", "-xf", tar, "-C", old]);

  // Use the historical lockfile and offline cache, or the prebuilt artifacts the release shipped.
  const cli = process.env[prefix + "_CLI_FIXTURE_FILE"];
  const review = process.env[prefix + "_REVIEW_FIXTURE_FILE"];
  const [cliSha, reviewSha] = bundles[version];
  if (cli !== undefined || review !== undefined) {
    if (!cli || Boolean(review) !== Boolean(reviewSha))
      throw new Error("Supply the fixed v" + version + " bundle fixtures");
    const artifacts: [string, string, string][] = [[cli, "dist/cli.js", cliSha]];
    if (review && reviewSha) artifacts.push([review, "review-agents/dist/review.js", reviewSha]);
    for (const [source, target, sha] of artifacts) {
      const path = join(old, target);
      mkdirSync(join(path, ".."), { recursive: true });
      copyFileSync(source, path);
      expect(digest(path)).toBe(sha);
    }
  } else {
    const fixtureCache = process.env.FORGE_TEST_HISTORICAL_BUN_CACHE;
    const install = ["bun", "install", "--offline", "--frozen-lockfile"];
    if (fixtureCache) install.push("--cache-dir", fixtureCache);
    else s.env.BUN_INSTALL_CACHE_DIR = process.env.BUN_INSTALL_CACHE_DIR || defaultInstallCache;
    s.ok(install, old);
    s.ok(["bun", "run", "build"], old);
  }
  // Keep the matching historical ledger writer for fixture data. bin/forge runs the bundle.
  renameSync(join(old, "src"), join(old, "historical-src"));
  return old;
}

/** Use the model catalog shipped with the historical CLI during fixture-only calls. */
export function withHistoricalModels<T>(
  env: Record<string, string>,
  historicalRoot: string,
  run: () => T,
): T {
  const previous = env.FORGE_MODELS_TOML;
  env.FORGE_MODELS_TOML = join(historicalRoot, "templates/models.toml");
  try {
    return run();
  } finally {
    if (previous === undefined) delete env.FORGE_MODELS_TOML;
    else env.FORGE_MODELS_TOML = previous;
  }
}

export function releaseCLI(s: Sandbox) {
  const release = join(s.root, "candidate");
  for (const path of [
    "kit.toml",
    "package.json",
    "bin",
    "core",
    "templates",
    "LICENSE",
    "README.md",
    "README.zh-CN.md",
  ]) {
    cpSync(join(kit, path), join(release, path), { recursive: true });
  }
  // Explicit final-candidate gates consume the already built bundle.
  if (process.env.FORGE_TEST_PREBUILT_CLI === "1")
    cpSync(join(kit, "dist"), join(release, "dist"), { recursive: true });
  else runDocsBuild(s, ["scripts/build.ts", join(release, "dist")], kit);
  return join(release, "bin/forge");
}
