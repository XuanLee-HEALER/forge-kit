import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";
import { withBoundDirectory } from "../shared/fs-safe-directory";
import { directoryPath, requireThat } from "./metadata";
import { fdStat, fileMode, noFollowFile, sameNode, skillStat } from "./directories";

function sameFile(a: fs.BigIntStats, b: fs.BigIntStats | undefined) {
  return (
    b &&
    sameNode(a, b) &&
    b.isFile() &&
    b.nlink === 1n &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/** Bind every directory component and verify a regular release file before and after reading. */
export function readReleaseFile(path: string) {
  const parent = directoryPath(dirname(path));
  const name = basename(path);
  const file = join(parent, name);
  return withBoundDirectory(
    "/",
    parent.split("/").filter(Boolean),
    (directory) => {
      const named = skillStat(file);
      requireThat(named && named.isFile() && named.nlink === 1n, `Invalid release file: ${file}`);
      const fd = directory.open(name, noFollowFile);
      requireThat(fd !== undefined, `Missing release file: ${file}`);
      try {
        const opened = fdStat(fd);
        requireThat(sameFile(named, opened), `Release file changed: ${file}`);
        const bytes = fs.readFileSync(fd);
        const after = fdStat(fd);
        // A second bound open checks the held ancestry as well as the visible file identity.
        const finalFd = directory.open(name, noFollowFile);
        requireThat(finalFd !== undefined, `Missing release file: ${file}`);
        try {
          requireThat(
            sameFile(opened, after) && sameFile(after, fdStat(finalFd)) && sameFile(after, skillStat(file)),
            `Release file changed: ${file}`,
          );
        } finally {
          fs.closeSync(finalFd);
        }
        return { bytes, mode: fileMode(after) };
      } finally {
        fs.closeSync(fd);
      }
    },
    false,
  );
}
