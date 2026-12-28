import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { requireThat } from "./metadata";
export const skillName = "forge-kit";
export interface Directory {
  path: string;
  fd: number;
}
export interface ProtectedPaths {
  paths: string[];
  uninstall: boolean;
  log: (message: string) => void;
}
export interface DirectoryOps {
  codex: Directory;
  skills: Directory;
  check(): void;
  at(parent: Directory, name: string, flags: number, mode?: number): number | undefined;
  openDirectory(parent: Directory, name: string, missing?: boolean): Directory | undefined;
  mkdir(parent: Directory, name: string): Directory;
  remove(
    parent: Directory,
    name: string,
    node: fs.BigIntStats,
    directory?: boolean,
    complete?: boolean,
  ): void;
  move(from: Directory, to: Directory, name: string, flag: number): void;
}
export const noFollowDirectory = fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW;
export const noFollowFile = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

export function sameNode(a: fs.BigIntStats | undefined, b: fs.BigIntStats | undefined) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}
export function skillStat(path: string) {
  return fs.lstatSync(path, { bigint: true, throwIfNoEntry: false });
}
export function fdStat(fd: number) {
  return fs.fstatSync(fd, { bigint: true });
}
export function fileMode(node: fs.BigIntStats) {
  return Number(node.mode & 0o7777n);
}
export class UnmanagedSkill extends Error {}
export function owned(condition: unknown, path: string): asserts condition {
  if (!condition) throw new UnmanagedSkill(`Unmanaged or modified Codex Skill: ${path}`);
}

// Use held Darwin directory descriptors for entry creation, exclusive moves and swaps.
export async function withSkillDirectories<T>(
  root: string,
  create: boolean,
  protectedPaths: ProtectedPaths,
  action: (ops: DirectoryOps) => T | Promise<T>,
): Promise<T | undefined> {
  const { dlopen, read } = await import("bun:ffi");
  const library = dlopen("/usr/lib/libSystem.B.dylib", {
    __error: { args: [], returns: "ptr" },
    pathconf: { args: ["ptr", "i32"], returns: "i64" },
    openat: { args: ["i32", "ptr", "i32", "i32", "i32", "i32", "i32", "i32", "i32"], returns: "i32" },
    mkdirat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    renameatx_np: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
  });
  const ops = library.symbols;
  const errorAddress = ops.__error();
  const errno = () => read.i32(errorAddress!);
  const component = (name: string) => Buffer.from(name + "\0");
  const pinned: Directory[] = [];
  let protectedDirectories: fs.BigIntStats[];
  const fail = (verb: string, path: string): never => {
    throw new Error(`Cannot ${verb} ${path} (errno ${errno()})`);
  };
  const check = () => {
    for (const dir of pinned) {
      const node = fdStat(dir.fd);
      requireThat(sameNode(skillStat(dir.path), node), `Codex directory changed: ${dir.path}`);
      requireThat(
        !protectedDirectories.some((protectedNode) => sameNode(node, protectedNode)),
        `Codex Skill path overlaps protected directory: ${dir.path}`,
      );
    }
  };
  const at = (parent: Directory, name: string, flags: number, mode = 0) => {
    const fd = ops.openat(parent.fd, component(name), flags, mode, 0, 0, 0, 0, mode);
    if (fd >= 0) return fd;
    if (errno() === 2) return undefined;
    fail("open", join(parent.path, name));
  };
  const openDirectory = (parent: Directory, name: string, missing = false) => {
    check();
    const path = join(parent.path, name);
    let fd = at(parent, name, noFollowDirectory);
    if (fd === undefined && missing) {
      if (ops.mkdirat(parent.fd, component(name), 0o700) !== 0 && errno() !== 17) fail("create", path);
      fd = at(parent, name, noFollowDirectory);
      requireThat(fd !== undefined, `Codex directory disappeared: ${path}`);
    }
    if (fd === undefined) return undefined;
    const dir = { path, fd };
    if (!sameNode(skillStat(path), fdStat(fd))) {
      fs.closeSync(fd);
      throw new Error(`Codex directory changed: ${path}`);
    }
    return dir;
  };
  const mkdir = (parent: Directory, name: string) => {
    check();
    if (ops.mkdirat(parent.fd, component(name), 0o700) !== 0) fail("create", join(parent.path, name));
    const dir = openDirectory(parent, name);
    requireThat(dir, `Codex directory disappeared: ${name}`);
    return dir;
  };
  const remove = (
    parent: Directory,
    name: string,
    node: fs.BigIntStats,
    directory = false,
    complete = false,
  ) => {
    check();
    const path = join(parent.path, name);
    const actual = skillStat(path);
    requireThat(
      sameNode(skillStat(parent.path), fdStat(parent.fd)) &&
        actual &&
        sameNode(actual, node) &&
        (!complete ||
          (actual.ctimeNs === node.ctimeNs &&
            actual.mtimeNs === node.mtimeNs &&
            actual.mode === node.mode &&
            actual.uid === node.uid &&
            actual.nlink === node.nlink &&
            actual.size === node.size)),
      `Codex entry changed: ${path}`,
    );
    if (ops.unlinkat(parent.fd, component(name), directory ? 0x80 : 0) !== 0) fail("remove", path);
  };
  const move = (from: Directory, to: Directory, name: string, flag: number) => {
    check();
    requireThat(
      sameNode(skillStat(from.path), fdStat(from.fd)) && sameNode(skillStat(to.path), fdStat(to.fd)),
      "Codex publication directory changed",
    );
    if (ops.renameatx_np(from.fd, component(name), to.fd, component(name), flag) !== 0)
      fail("publish or move Codex Skill", join(to.path, name));
  };
  try {
    const checked = checkSkillOverlap(root, protectedPaths, (path) => {
      // Darwin _PC_CASE_SENSITIVE, queried without creating probe entries.
      const value = ops.pathconf(component(path), 11);
      requireThat(value === 0n || value === 1n, `Cannot determine directory case sensitivity: ${path}`);
      return value === 1n;
    });
    if (!checked) return;
    protectedDirectories = checked;
    pinned.push({ path: "/", fd: fs.openSync("/", noFollowDirectory) });
    for (const name of root.split("/").filter(Boolean)) {
      const dir = openDirectory(pinned[pinned.length - 1], name, create);
      if (!dir) return;
      pinned.push(dir);
    }
    const codex = pinned[pinned.length - 1];
    const skills = openDirectory(codex, "skills", create);
    if (!skills) return;
    pinned.push(skills);
    check();
    return await action({ codex, skills, check, at, openDirectory, mkdir, remove, move });
  } finally {
    for (const dir of pinned.reverse()) fs.closeSync(dir.fd);
    library.close();
  }
}

// Canonicalize existing components and normalize absent tails using the enclosing volume.
function physicalSkillPath(
  path: string,
  caseSensitive: (path: string) => boolean,
  links = 0,
): { path: string; existing: string } {
  try {
    const physical = fs.realpathSync(path);
    return { path: physical, existing: physical };
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" &&
      (error as NodeJS.ErrnoException).code !== "ENOTDIR"
    )
      throw error;
    // A dangling discovery-root link may become valid when Codex ancestors are created.
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && skillStat(path)?.isSymbolicLink()) {
      requireThat(links < 40, `Too many directory symlinks: ${path}`);
      return physicalSkillPath(resolve(dirname(path), fs.readlinkSync(path)), caseSensitive, links + 1);
    }
    const parent = physicalSkillPath(dirname(path), caseSensitive, links);
    const name = caseSensitive(parent.existing) ? basename(path) : basename(path).toLowerCase();
    return { path: join(parent.path, name), existing: parent.existing };
  }
}

// Reject conflicts before opening or creating any Codex ancestor, then pin existing protected identities.
function checkSkillOverlap(
  root: string,
  { paths, uninstall, log }: ProtectedPaths,
  caseSensitive: (path: string) => boolean,
) {
  const target = join(root, "skills", skillName);
  const contains = (parent: string, child: string) => child === parent || child.startsWith(parent + "/");
  const overlaps = (protectedPath: string, codex: string, skill: string) =>
    contains(protectedPath, codex) || contains(protectedPath, skill) || contains(skill, protectedPath);
  const physical = (path: string) => physicalSkillPath(path, caseSensitive).path;
  const physicalRoot = physical(root);
  const physicalSkills = physical(join(root, "skills"));
  // Never resolve a user-supplied link at the target itself.
  const physicalTarget = skillStat(target)?.isDirectory()
    ? physical(target)
    : join(physicalSkills, skillName);
  const discovery = join(process.env.HOME || homedir(), ".agents", "skills");
  const protectedPaths = [...paths, discovery];
  const physicalPaths = protectedPaths.map(physical);
  const conflict = protectedPaths.findIndex(
    (path, index) =>
      overlaps(path, root, target) || overlaps(physicalPaths[index], physicalRoot, physicalTarget),
  );
  if (conflict !== -1) {
    const scope = conflict === paths.length ? "the other Codex discovery root" : "portable installation";
    const message = `Codex Skill path overlaps ${scope}: ${target}`;
    if (uninstall) {
      log(`Keeping Codex Skill: ${message}`);
      return;
    }
    throw new Error(message);
  }
  return physicalPaths.flatMap((path) => {
    try {
      const node = skillStat(path);
      return node?.isDirectory() ? [node] : [];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      return [];
    }
  });
}
