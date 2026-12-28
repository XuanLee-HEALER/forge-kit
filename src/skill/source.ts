import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { version } from "../../package.json";
import { findKitRoot } from "../workbench/kit-root";
import {
  directoryPath,
  hash,
  releasePattern,
  requireThat,
  skillAsset,
  validateSkillMetadata,
} from "./metadata";
import { skillStat } from "./directories";
import { readReleaseFile } from "./asset-read";

function protectedReleasePaths(root: string, paths: Set<string>) {
  paths.add(root);
  const releases = dirname(root);
  if (basename(releases) === "releases" && releasePattern.test(basename(root))) {
    paths.add(dirname(releases));
    paths.add(releases);
    paths.add(join(dirname(releases), "current"));
  }
}

/** Locate the current release resource and protect the actual running distribution as well. */
export function skillSource() {
  const fromEnv = process.env.FORGE_KIT_ROOT;
  if (fromEnv && fs.existsSync(join(fromEnv, "kit.toml"))) directoryPath(fromEnv);
  const root = findKitRoot();
  const manifest = Bun.TOML.parse(readReleaseFile(join(root, "kit.toml")).bytes.toString("utf8")) as {
    kit?: { name?: unknown; version?: unknown };
  };
  const tag = `v${version}`;
  requireThat(
    releasePattern.test(tag) && manifest.kit?.name === "forge-kit" && manifest.kit.version === version,
    "Global Skill release manifest version mismatch",
  );
  const { bytes, mode } = readReleaseFile(join(root, skillAsset));
  validateSkillMetadata(bytes);
  const marker = join(root, ".forge-install.json");
  if (skillStat(marker)) {
    const record = JSON.parse(readReleaseFile(marker).bytes.toString("utf8"));
    requireThat(
      record?.format === 1 &&
        record.tag === tag &&
        typeof record.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(record.sha256) &&
        record.files?.[skillAsset] === `file:${mode}:${hash(bytes)}`,
      "Verified Codex Skill asset changed",
    );
  }
  const paths = new Set<string>();
  protectedReleasePaths(root, paths);
  const runningEntry = fs.realpathSync(resolve(process.argv[1]));
  const actualRoot =
    basename(dirname(runningEntry)) === "dist"
      ? dirname(dirname(runningEntry))
      : dirname(dirname(dirname(runningEntry)));
  protectedReleasePaths(actualRoot, paths);
  const forge = Bun.which("forge");
  if (forge) paths.add(resolve(forge));
  return { bytes, tag, paths: [...paths] };
}
