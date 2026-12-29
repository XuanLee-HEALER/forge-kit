import { type BigIntStats, fstatSync, lstatSync, readSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../../shared/fs-safe";
import { artifactImageFormat, matchesImage } from "./artifact-image";
import { forbidden, invalidRequest, notFound, UiError } from "./http-error";
import { missingPath } from "../projections/ledger-reader";
import { redactUiText } from "../../instance-registry/response-redaction";

const maxBytes = 256 * 1024;
const maxImageBytes = 10 * 1024 * 1024;
const scopeDirectory = { spec: "specs", run: "runs" } as const;
export type ArtifactScope = keyof typeof scopeDirectory;
type ArtifactNode = { path: string; name: string; kind: "file" | "directory"; children?: ArtifactNode[] };

const unsupportedArtifact = () =>
  new UiError(400, "unsupported_artifact", "Only safe UTF-8 text can be previewed.");
const unsupportedImage = () =>
  new UiError(400, "unsupported_artifact", "The image format or file signature is not supported.");
const artifactTooLarge = () =>
  new UiError(413, "artifact_too_large", "The image exceeds the 10 MiB preview limit.");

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
    if (!identity.at(-1)?.isDirectory()) throw forbidden("resource");
    path = join(path, name);
    const stat = lstatSync(path, { bigint: true });
    if (stat.isSymbolicLink() || (!stat.isDirectory() && !stat.isFile())) throw forbidden("resource");
    identity.push(stat);
  }
  if (realpathWithin(root, path, { includeRoot: false }) !== path) throw forbidden("resource");
  return { path, stat: identity.at(-1)!, identity };
}

function checkUnchanged(root: string, names: string[], original: ReturnType<typeof checkPath>): BigIntStats {
  const current = checkPath(root, names);
  if (
    current.identity.some(
      ({ dev, ino }, i) => dev !== original.identity[i].dev || ino !== original.identity[i].ino,
    )
  )
    throw forbidden("resource");
  return current.stat;
}

/** Build a tree of safe names. Each subtree is verified before its contents are included. */
function tree(root: string, names: string[], prefix: string): ArtifactNode[] {
  const checked = checkPath(root, names);
  if (!checked.stat.isDirectory()) throw forbidden("resource");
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
      if (error instanceof UiError) throw error;
      throw forbidden("resource");
    }
  };
  return { spec: readScope("spec"), run: readScope("run") };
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

  // Retain whole lines. The text redactor also masks sensitive values that span the cut.
  return redactUiText(decoded.slice(0, decoded.lastIndexOf("\n") + 1));
}

function sameContents(before: BigIntStats, after: BigIntStats): boolean {
  return before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;
}

/** A changed file takes precedence over the result of its unverified read. */
function verifyRead(
  root: string,
  names: string[],
  checked: ReturnType<typeof checkPath>,
  image?: { fd: number; opened: BigIntStats },
): void {
  const current = checkUnchanged(root, names, checked);
  if (
    image &&
    (!sameContents(image.opened, current) ||
      !sameContents(image.opened, fstatSync(image.fd, { bigint: true })))
  )
    throw forbidden("resource");
}

/** Keep the descriptor bound to its checked physical path until the read has been verified. */
function withArtifactFile<T>(
  root: string,
  taskId: string,
  scope: string,
  path: string,
  stableContents: boolean,
  read: (fd: number, opened: BigIntStats) => T,
): T {
  if (!validTaskId(taskId)) throw invalidRequest("The task ID is invalid.");
  const components = path.split("/");
  if (components.some((name) => !safeSegment(name))) throw forbidden("resource");
  const names = [".workbench", scopePath(scope), taskId, ...components];
  let bound = false;
  try {
    const checked = checkPath(root, names);
    if (!checked.stat.isFile()) throw unsupportedArtifact();
    bound = true;
    return withBoundRegularFile(checked.path, checked.stat, (fd, opened) => {
      checkUnchanged(root, names, checked);
      try {
        return read(fd, opened);
      } finally {
        verifyRead(root, names, checked, stableContents ? { fd, opened } : undefined);
      }
    });
  } catch (error) {
    if (error instanceof UiError) throw error;
    if (!bound && missingPath(error)) throw notFound("The artifact was not found.");
    throw forbidden("resource");
  }
}

function readBytes(fd: number, offset: number, length: number): Buffer<ArrayBuffer> {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const count = readSync(fd, buffer, read, length - read, offset + read);
    if (count === 0) break;
    read += count;
  }
  return buffer.subarray(0, read);
}

type ImageFormat = NonNullable<ReturnType<typeof artifactImageFormat>>;

/** Check the bound size and signature before publishing metadata or reading the full image. */
function readImage(fd: number, opened: BigIntStats, format: ImageFormat) {
  if (opened.size > BigInt(maxImageBytes)) throw artifactTooLarge();
  const size = Number(opened.size);
  const read = (offset: number, length: number) => {
    const bytes = readBytes(fd, offset, length);
    if (bytes.length !== length) throw forbidden("resource");
    return bytes;
  };
  if (!matchesImage(format, size, read)) throw unsupportedImage();
  return { size, read };
}

/** Return checked image metadata or a redacted preview under the text byte limit. */
export function readArtifact(root: string, taskId: string, scope: string, path: string) {
  const format = artifactImageFormat(path);
  return withArtifactFile(root, taskId, scope, path, !!format, (fd, opened) => {
    if (format) {
      const { size } = readImage(fd, opened, format);
      return { scope, path, kind: "image", mime_type: format.mime, size_bytes: size } as const;
    }
    const buffer = readBytes(fd, 0, maxBytes + 1);
    const truncated = buffer.length > maxBytes || opened.size > BigInt(maxBytes);
    const text = previewText(buffer.subarray(0, maxBytes), truncated);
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
}

/** Independently verify the selected file and release only complete allowlisted image bytes. */
export function readArtifactMedia(root: string, taskId: string, scope: string, path: string) {
  const format = artifactImageFormat(path);
  return withArtifactFile(root, taskId, scope, path, true, (fd, opened) => {
    if (!format) throw unsupportedImage();
    const { size, read } = readImage(fd, opened, format);
    return { mime: format.mime, bytes: read(0, size) };
  });
}
