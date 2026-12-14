import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync } from "node:fs";
import { replaceWithTemporaryFile } from "../../shared/fs-safe";
import { withBoundDirectory } from "../../shared/fs-safe-directory";

/** Publish a complete Markdown projection to a checked task directory without following links. */
export function writeMemory(root: string, taskId: string, markdown: string): void {
  if (!/^[a-zA-Z0-9._-]{3,80}$/.test(taskId)) throw new Error("Invalid task ID");
  const name = "memory.md";
  const temporary = name + "." + randomUUID() + ".tmp";
  withBoundDirectory(root, [".workbench", "runs", taskId], (directory) => {
    const checkTarget = () => {
      const fd = directory.open(name, constants.O_RDONLY | constants.O_NONBLOCK);
      if (fd === undefined) return;
      try {
        const identity = fstatSync(fd);
        if (!identity.isFile() || identity.nlink !== 1) throw new Error("Expected a regular memory file");
      } finally {
        closeSync(fd);
      }
    };
    checkTarget();
    let created: { dev: bigint; ino: bigint };
    replaceWithTemporaryFile(markdown, {
      create: () => {
        const fd = directory.open(
          temporary,
          constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
          0o600,
        );
        if (fd === undefined) throw new Error("Cannot create temporary memory file");
        try {
          created = fstatSync(fd, { bigint: true });
          return fd;
        } catch (error) {
          closeSync(fd);
          directory.remove(temporary);
          throw error;
        }
      },
      publish: () => {
        checkTarget();
        const fd = directory.open(temporary, constants.O_RDONLY | constants.O_NONBLOCK);
        if (fd === undefined) throw new Error("Temporary memory file disappeared");
        try {
          const current = fstatSync(fd, { bigint: true });
          if (
            !current.isFile() ||
            current.nlink !== 1n ||
            current.dev !== created.dev ||
            current.ino !== created.ino
          )
            throw new Error("Temporary memory file changed before publication");
        } finally {
          closeSync(fd);
        }
        directory.rename(temporary, name);
      },
      remove: () => directory.remove(temporary),
    });
  });
}
