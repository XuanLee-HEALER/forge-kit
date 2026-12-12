import { type BigIntStats, lstatSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import { secretRedactor, sensitiveRuntimeKey } from "../shared/redact";
import { forbidden, invalidRequest, notFound, UiError } from "./http-error";
import { missingPath } from "./ledger-reader";
import { redactUiText } from "./response-redaction";

const maxBytes = 256 * 1024;
const scopeDirectory = { spec: "specs", run: "runs" } as const;
export type ArtifactScope = keyof typeof scopeDirectory;
type ArtifactNode = { path: string; name: string; kind: "file" | "directory"; children?: ArtifactNode[] };

const unsupportedArtifact = () =>
  new UiError(400, "unsupported_artifact", "Only safe UTF-8 text can be previewed.");

const controlCharacters = new RegExp("[\\x00-\\x1f\\x7f-\\x9f]", "u");
const nonTextCharacters = new RegExp("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f\\x7f-\\x9f]", "u");

/** Validate task IDs using the ledger's accepted task ID format and reject dot segments. */
export function validTaskId(taskId: string): boolean {
  return /^[a-zA-Z0-9._-]{3,80}$/.test(taskId) && taskId !== "." && taskId !== "..";
}

function safeSegment(name: string): boolean {
  return (
    !!name &&
    name !== "." &&
    name !== ".." &&
    !/[\\/]/.test(name) &&
    !controlCharacters.test(name) &&
    !/%[0-9a-f]{2}/i.test(name) &&
    redactUiText(name) === name
  );
}

function scopePath(scope: string): string {
  if (scope !== "spec" && scope !== "run") throw invalidRequest("Select the spec or run scope.");
  return scopeDirectory[scope];
}

/** Validate the physical chain starting at the currently bound root. */
function checkPath(root: string, names: string[]) {
  let path = root;
  const identity: BigIntStats[] = [lstatSync(root, { bigint: true })];
  if (!identity[0].isDirectory() || realpathSync.native(root) !== root) throw forbidden();
  for (const name of names) {
    if (!identity.at(-1)?.isDirectory()) throw forbidden();
    path = join(path, name);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw forbidden();
    identity.push(stat);
  }
  if (realpathWithin(root, path, { includeRoot: false }) !== path) throw forbidden();
  return { path, stat: identity.at(-1)!, identity };
}

function checkUnchanged(root: string, names: string[], original: ReturnType<typeof checkPath>): void {
  const current = checkPath(root, names);
  if (
    current.identity.some(
      ({ dev, ino }, i) => dev !== original.identity[i].dev || ino !== original.identity[i].ino,
    )
  )
    throw forbidden();
}

/** Build a tree of safe names. Each subtree is verified before its contents are included. */
function tree(root: string, names: string[], prefix: string): ArtifactNode[] {
  const checked = checkPath(root, names);
  if (!checked.stat.isDirectory()) throw forbidden();
  const children: ArtifactNode[] = [];
  for (const name of readdirSync(checked.path).sort()) {
    if (!safeSegment(name)) continue;
    const child = [...names, name];
    const path = prefix + name;
    try {
      const { stat } = checkPath(root, child);
      if (stat.isDirectory())
        children.push({ path, name, kind: "directory", children: tree(root, child, path + "/") });
      else children.push({ path, name, kind: "file" });
    } catch {
      // An unsafe or concurrently removed child is excluded from the public tree.
    }
  }
  checkUnchanged(root, names, checked);
  return children;
}

/** List spec and run artifacts for an already verified task. Missing groups are empty. */
export function listArtifacts(root: string, taskId: string) {
  if (!validTaskId(taskId)) throw invalidRequest("The task ID is invalid.");
  const readScope = (scope: ArtifactScope) => {
    try {
      return tree(root, [".workbench", scopeDirectory[scope], taskId], "");
    } catch (error) {
      if (missingPath(error)) return [];
      throw forbidden();
    }
  };
  return { spec: readScope("spec"), run: readScope("run") };
}

/** Remove a partial sensitive JSON field before the UTF-8 preview is cut. */
function trimPartialField(text: string): string {
  const suffix = /"([^"\\\r\n]+)"\s*:\s*"(?:[^"\\]|\\[\s\S])*\\?$/.exec(text);
  return suffix && sensitiveRuntimeKey(suffix[1]) ? text.slice(0, suffix.index) : text;
}

/** Truncate only after redaction and discard the last unverified chunk at the preview boundary. */
function previewText(buffer: Uint8Array, truncated: boolean): string {
  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(buffer, { stream: truncated });
  } catch {
    throw unsupportedArtifact();
  }
  if (nonTextCharacters.test(decoded)) throw unsupportedArtifact();
  if (!truncated) return redactUiText(decoded);

  const completeLines = trimPartialField(decoded.slice(0, decoded.lastIndexOf("\n") + 1));
  let confirmed = "";
  const redactor = secretRedactor((safe) => {
    confirmed += safe;
  });
  redactor.write(completeLines);
  // Without finishing the redactor, credential tokens that touch the cut stay buffered.
  return redactUiText(trimPartialField(confirmed));
}

/** Read a bound regular file and return only redacted text within the published byte limit. */
export function readArtifact(root: string, taskId: string, scope: string, path: string) {
  if (!validTaskId(taskId)) throw invalidRequest("The task ID is invalid.");
  const components = path.split("/");
  if (components.some((name) => !safeSegment(name))) throw forbidden();
  const names = [".workbench", scopePath(scope), taskId, ...components];
  try {
    const checked = checkPath(root, names);
    if (!checked.stat.isFile()) throw unsupportedArtifact();
    const result = withBoundRegularFile(checked.path, checked.stat, (fd, opened) => {
      checkUnchanged(root, names, checked);
      const buffer = Buffer.alloc(maxBytes + 1);
      let read = 0;
      while (read < buffer.length) {
        const count = readSync(fd, buffer, read, buffer.length - read, read);
        if (count === 0) break;
        read += count;
      }
      checkUnchanged(root, names, checked);
      const truncated = read > maxBytes || opened.size > BigInt(maxBytes);
      const text = previewText(buffer.subarray(0, Math.min(read, maxBytes)), truncated);
      const bytes = Buffer.from(text);
      return {
        scope,
        path,
        text:
          bytes.length <= maxBytes
            ? text
            : new TextDecoder().decode(bytes.subarray(0, maxBytes), { stream: true }),
        truncated: truncated || bytes.length > maxBytes,
      };
    });
    return result;
  } catch (error) {
    if (error instanceof UiError) throw error;
    if (missingPath(error)) throw notFound("The artifact was not found.");
    throw forbidden();
  }
}
