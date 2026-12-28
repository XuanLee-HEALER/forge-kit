import * as fs from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
export { sha256Hex as hash } from "../shared/hash";
export function requireThat(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
export const releasePattern = /^v\d+\.\d+\.\d+$/;
export const skillAsset = "global-skills/forge-kit/SKILL.md";
export function directoryPath(input: string): string {
  const path = resolve(input);
  function physical(directory: string): string {
    if (directory === "/") return directory;
    const parent = physical(dirname(directory));
    const target = join(parent, basename(directory));
    const node = fs.lstatSync(target, { throwIfNoEntry: false });
    if (node?.isSymbolicLink()) {
      requireThat(["/var", "/tmp", "/etc"].includes(target), `Unexpected directory symlink: ${target}`);
      return fs.realpathSync(target);
    }
    requireThat(!node || node.isDirectory(), `Expected a directory: ${target}`);
    return target;
  }
  return physical(path);
}
export function validateSkillMetadata(bytes: Uint8Array) {
  const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const match = /^---\r?\nname: forge-kit\r?\ndescription: ("[^\r\n]+")\r?\n---\r?\n([\s\S]+)$/.exec(content);
  requireThat(
    match && JSON.parse(match[1]).trim() && match[2].trim(),
    "Invalid global Skill metadata or body",
  );
}
