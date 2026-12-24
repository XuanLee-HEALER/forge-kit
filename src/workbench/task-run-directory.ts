import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const taskName = /^[a-zA-Z0-9._-]{3,80}$/;

export function runsRoot(root: string) {
  const dir = join(root, ".workbench", "runs");
  if (existsSync(dir) && !lstatSync(dir).isDirectory()) throw new Error("Expected a runs directory: " + dir);
  return dir;
}

export function taskRunDirectory(root: string, task: string) {
  if (!taskName.test(task)) throw new Error("Invalid task ID");
  const dir = join(runsRoot(root), task);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error("Expected a task runs directory: " + dir);
  return dir;
}
