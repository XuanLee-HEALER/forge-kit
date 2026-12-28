import * as fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { hash, requireThat, directoryPath, releasePattern, validateSkillMetadata } from "./metadata";
import {
  type Directory,
  type DirectoryOps,
  fdStat,
  fileMode,
  noFollowFile,
  owned,
  sameNode,
  skillName,
  skillStat,
  UnmanagedSkill,
  withSkillDirectories,
} from "./directories";
const skillRecord = ".forge-skill-install.json";
const skillProduct = "forge-kit/global-codex-skill";
const skillMode = 0o644;
const recordMode = 0o600;
const uid = process.getuid!();
// Bind the complete two-file record to its directory and file identities before trusting it.
function ownedSkill(ops: DirectoryOps, parent: Directory) {
  ops.check();
  const path = join(parent.path, skillName);
  const node = skillStat(path);
  if (!node) return;
  owned(node.isDirectory() && node.uid === BigInt(uid) && (fileMode(node) & 0o7022) === 0, path);
  const dir = ops.openDirectory(parent, skillName);
  owned(dir, path);
  try {
    owned(
      sameNode(node, fdStat(dir.fd)) &&
        fs.readdirSync(path).sort().join("\0") === [skillRecord, "SKILL.md"].join("\0"),
      path,
    );
    const files: Record<string, { node: fs.BigIntStats; bytes: Buffer }> = {};
    for (const [name, mode] of [
      ["SKILL.md", skillMode],
      [skillRecord, recordMode],
    ] as const) {
      const file = join(path, name);
      const named = skillStat(file);
      owned(
        named &&
          named.isFile() &&
          named.nlink === 1n &&
          named.uid === BigInt(uid) &&
          fileMode(named) === mode,
        path,
      );
      const fd = ops.at(dir, name, noFollowFile);
      owned(fd !== undefined, path);
      try {
        const opened = fdStat(fd);
        owned(sameNode(named, opened), path);
        const bytes = fs.readFileSync(fd);
        const after = fdStat(fd);
        owned(
          sameNode(after, skillStat(file)) &&
            after.nlink === 1n &&
            after.uid === BigInt(uid) &&
            fileMode(after) === mode &&
            opened.mtimeNs === after.mtimeNs &&
            opened.ctimeNs === after.ctimeNs &&
            opened.size === after.size,
          path,
        );
        files[name] = { node: after, bytes };
      } finally {
        fs.closeSync(fd);
      }
    }
    let record: { format: unknown; product: unknown; tag: string; mode: unknown; sha256: unknown };
    try {
      record = JSON.parse(files[skillRecord].bytes.toString("utf8"));
      validateSkillMetadata(files["SKILL.md"].bytes);
    } catch {
      throw new UnmanagedSkill(`Invalid Codex Skill ownership record: ${path}`);
    }
    owned(
      record &&
        Object.keys(record).sort().join(",") === "format,mode,product,sha256,tag" &&
        record.format === 1 &&
        record.product === skillProduct &&
        typeof record.tag === "string" &&
        releasePattern.test(record.tag) &&
        record.mode === skillMode &&
        record.sha256 === hash(files["SKILL.md"].bytes),
      path,
    );
    owned(
      sameNode(skillStat(path), node) &&
        fs.readdirSync(path).sort().join("\0") === [skillRecord, "SKILL.md"].join("\0"),
      path,
    );
    return { node, files, record };
  } finally {
    fs.closeSync(dir.fd);
  }
}

type Skill = NonNullable<ReturnType<typeof ownedSkill>>;

function sameSkill(a: Skill | undefined, b: Skill | undefined) {
  return (
    !!a &&
    !!b &&
    sameNode(a.node, b.node) &&
    ["SKILL.md", skillRecord].every(
      (name) =>
        sameNode(a.files[name].node, b.files[name].node) &&
        a.files[name].bytes.equals(b.files[name].bytes) &&
        a.files[name].node.mtimeNs === b.files[name].node.mtimeNs &&
        a.files[name].node.ctimeNs === b.files[name].node.ctimeNs,
    )
  );
}

function removeSkill(ops: DirectoryOps, parent: Directory, expected: Skill) {
  const actual = ownedSkill(ops, parent);
  requireThat(sameSkill(actual, expected), `Detached Codex Skill changed: ${join(parent.path, skillName)}`);
  const dir = ops.openDirectory(parent, skillName);
  requireThat(dir, "Detached Codex Skill disappeared");
  try {
    requireThat(sameNode(fdStat(dir.fd), expected.node), `Detached Codex Skill changed: ${dir.path}`);
    for (const name of ["SKILL.md", skillRecord])
      ops.remove(dir, name, expected.files[name].node, false, true);
    ops.remove(parent, skillName, expected.node, true);
  } finally {
    fs.closeSync(dir.fd);
  }
}

/** Retain unexpected detached content and identify the staging location on failure. */
function cleanStage(
  ops: DirectoryOps,
  codex: Directory,
  stage: Directory,
  stageName: string,
  stageNode: fs.BigIntStats,
  candidate: Skill | undefined,
) {
  try {
    const remaining = skillStat(join(stage.path, skillName));
    if (remaining) {
      const actual = ownedSkill(ops, stage);
      if (candidate && sameSkill(actual, candidate)) removeSkill(ops, stage, candidate);
      else throw new Error("Unexpected detached contents");
    }
    ops.remove(codex, stageName, stageNode, true);
  } catch (error) {
    throw new Error(`Codex Skill staging retained at ${stage.path}: ${(error as Error).message}`);
  } finally {
    fs.closeSync(stage.fd);
  }
}
// Stage outside discovery, move whole directories, and preserve any unexpected detached contents.
async function manageSkill(
  ops: DirectoryOps,
  bytes: Buffer | undefined,
  tag: string,
  force: boolean,
  checkSignal: () => void,
  log: (message: string) => void,
) {
  checkSignal();
  const { codex, skills } = ops;
  const target = join(skills.path, skillName);
  const uninstall = bytes === undefined;
  const lockName = ".forge-skill-install-lock";
  const lock = ops.mkdir(skills, lockName);
  const lockNode = fdStat(lock.fd);
  try {
    // Signal listeners run on the event loop. Yield only inside the owned cleanup scopes.
    await Bun.sleep(0);
    checkSignal();
    let previous: Skill | undefined;
    try {
      previous = ownedSkill(ops, skills);
    } catch (error) {
      if (uninstall && error instanceof UnmanagedSkill) {
        log(`Keeping ${target}: ${(error as Error).message}`);
        return;
      }
      throw error;
    }
    if (uninstall && !previous) return;
    const record = uninstall
      ? undefined
      : {
          format: 1,
          product: skillProduct,
          tag,
          sha256: hash(bytes),
          mode: skillMode,
        };
    if (
      previous &&
      record &&
      previous.record.tag === tag &&
      previous.record.sha256 === record.sha256 &&
      !force
    )
      return "unchanged" as const;
    const stageName = `.forge-skill-stage-${randomUUID()}`;
    const stage = ops.mkdir(codex, stageName);
    const stageNode = fdStat(stage.fd);
    let candidate: Skill | undefined;
    try {
      if (!uninstall) {
        const dir = ops.mkdir(stage, skillName);
        const created: [string, fs.BigIntStats][] = [];
        try {
          for (const [name, value, mode] of [
            ["SKILL.md", bytes, skillMode],
            [skillRecord, JSON.stringify(record), recordMode],
          ] as const) {
            const fd = ops.at(
              dir,
              name,
              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW,
              mode,
            );
            requireThat(fd !== undefined, "Codex staging file disappeared");
            try {
              created.push([name, fdStat(fd)]);
              fs.writeFileSync(fd, value);
              fs.fchmodSync(fd, mode);
            } finally {
              fs.closeSync(fd);
            }
          }
          candidate = ownedSkill(ops, stage);
        } catch (error) {
          for (const [name, node] of created.reverse()) ops.remove(dir, name, node);
          ops.remove(stage, skillName, fdStat(dir.fd), true);
          throw error;
        } finally {
          fs.closeSync(dir.fd);
        }
      }
      await Bun.sleep(0);
      checkSignal();
      const current = ownedSkill(ops, skills);
      requireThat(previous ? sameSkill(previous, current) : !current, `Codex Skill changed: ${target}`);
      if (uninstall) ops.move(skills, stage, skillName, 0x4);
      else ops.move(stage, skills, skillName, previous ? 0x2 : 0x4);
      if (previous) {
        try {
          requireThat(sameSkill(ownedSkill(ops, stage), previous), "Detached Codex Skill changed");
        } catch (error) {
          // Restore only if the public name is still the expected new tree (or absent after uninstall).
          const actual = ownedSkill(ops, skills);
          requireThat(
            uninstall ? !actual : sameSkill(actual, candidate),
            `Cannot restore changed Codex Skill; retained at ${join(stage.path, skillName)}`,
          );
          ops.move(stage, skills, skillName, uninstall ? 0x4 : 0x2);
          throw error;
        }
        removeSkill(ops, stage, previous);
      }
      if (uninstall) log(`Removed managed Codex Skill at ${target}`);
      await Bun.sleep(0);
      checkSignal();
      return previous ? ("updated" as const) : ("installed" as const);
    } finally {
      cleanStage(ops, codex, stage, stageName, stageNode, candidate);
    }
  } finally {
    try {
      ops.remove(skills, lockName, lockNode, true);
    } finally {
      fs.closeSync(lock.fd);
    }
  }
}

export interface SkillOptions {
  root?: string;
  force?: boolean;
  checkSignal?: () => void;
  log?: (message: string) => void;
}

/** Mutate or remove a managed global skill using the shared pinned-directory publication path. */
export async function globalSkill(
  paths: string[],
  bytes: Buffer | undefined,
  tag: string,
  options: SkillOptions = {},
) {
  const {
    root: rootArg = process.env.CODEX_HOME || join(process.env.HOME || homedir(), ".codex"),
    force = false,
    checkSignal = () => {},
    log = () => {},
  } = options;
  let root: string;
  try {
    root = directoryPath(rootArg);
    directoryPath(join(root, "skills"));
  } catch (error) {
    if (bytes === undefined && !(error as NodeJS.ErrnoException).code) {
      log(`Keeping Codex Skill: ${(error as Error).message}`);
      return;
    }
    throw error;
  }
  if (bytes !== undefined) {
    requireThat(releasePattern.test(tag), "Invalid global Skill release tag");
    validateSkillMetadata(bytes);
  }
  return withSkillDirectories(
    root,
    bytes !== undefined,
    { paths, uninstall: bytes === undefined, log },
    (ops) => manageSkill(ops, bytes, tag, force, checkSignal, log),
  );
}

/** Observe ownership without creating directories, locks or staging entries. */
export async function globalSkillStatus(rootArg: string, paths: string[], bytes: Buffer, tag: string) {
  try {
    const root = directoryPath(rootArg);
    directoryPath(join(root, "skills"));
    const result = await withSkillDirectories(
      root,
      false,
      { paths, uninstall: false, log: () => {} },
      (ops) => {
        const previous = ownedSkill(ops, ops.skills);
        if (!previous) return { status: "missing" };
        return {
          status:
            previous.record.tag === tag && previous.record.sha256 === hash(bytes)
              ? "current"
              : "update_available",
          installedTag: previous.record.tag,
        };
      },
    );
    return result ?? { status: "missing" };
  } catch (error) {
    if (
      error instanceof UnmanagedSkill ||
      (error instanceof Error &&
        /Unexpected directory symlink|Expected a directory|Codex Skill path overlaps/.test(error.message))
    ) {
      return { status: "conflict", reason: error.message };
    }
    throw error;
  }
}
