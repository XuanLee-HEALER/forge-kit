import { spyOn } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";

const directories = ["/etc", "/private/etc", "/usr/local/etc", "/opt/homebrew/etc"];
const parents = ["/private", "/usr", "/usr/local", "/opt", "/opt/homebrew"];

/** Redirect only fixed system Git input paths to an isolated physical filesystem tree. */
export function installSystemInputFixture(root: string, observeOpen?: (path: fs.PathLike) => void) {
  const accesses: string[] = [];
  const redirect = (path: unknown) => {
    if (
      typeof path !== "string" ||
      (!parents.includes(path) &&
        !directories.some(
          (dir) => path === dir || ["gitconfig", "gitattributes"].some((leaf) => path === `${dir}/${leaf}`),
        ))
    )
      return path;
    accesses.push(path);
    return join(root, path);
  };
  const lstat = fs.lstatSync;
  const realpath = fs.realpathSync.native;
  const open = fs.openSync;
  const readlink = fs.readlinkSync;
  const stat = fs.statSync;
  const statSpy = spyOn(fs, "statSync").mockImplementation(((path, options) =>
    Reflect.apply(stat, fs, [redirect(path), options])) as typeof stat);
  const lstatSpy = spyOn(fs, "lstatSync").mockImplementation(((path, options) =>
    Reflect.apply(lstat, fs, [redirect(path), options])) as typeof lstat);
  const realpathSpy = spyOn(fs.realpathSync, "native").mockImplementation(((path, options) => {
    const mapped = redirect(path);
    const result = Reflect.apply(realpath, fs, [mapped, options]);
    return mapped !== path && typeof result === "string" && result.startsWith(root + "/")
      ? result.slice(root.length)
      : result;
  }) as typeof realpath);
  const openSpy = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
    observeOpen?.(path);
    return open(redirect(path) as fs.PathLike, flags, mode);
  });
  const readlinkSpy = spyOn(fs, "readlinkSync").mockImplementation(((path, options) =>
    Reflect.apply(readlink, fs, [redirect(path), options])) as typeof readlink);
  return {
    accesses,
    restore() {
      readlinkSpy.mockRestore();
      openSpy.mockRestore();
      realpathSpy.mockRestore();
      lstatSpy.mockRestore();
      statSpy.mockRestore();
    },
  };
}
