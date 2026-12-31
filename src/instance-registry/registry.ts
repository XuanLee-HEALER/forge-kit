import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { atomicWriteFile, withBoundRegularFile } from "../shared/fs-safe";
import { sha256Hex } from "../shared/hash";
import { localPath, readRequired } from "../shared/local-files";
import { findWorkbenchRoot } from "../workbench/config";
import { parseInstanceYaml } from "../workbench/instance-config";
import { redactUiText } from "./response-redaction";

export const uiHost = "127.0.0.1";
export const uiPort = 4318;

export interface Instance {
  id: string;
  name: string;
  root: string;
  registered_at: string;
  last_seen_at: string;
}

export interface RegistryService {
  host: typeof uiHost;
  port: number;
  kit_root: string | null;
  kit_version: string | null;
}

export interface Registry {
  schema_version: 1;
  service: RegistryService;
  instances: Instance[];
}

class RegistryError extends Error {}

const fallbackId = "workbench";
const idAssignmentError = "Cannot assign a unique Forge UI instance ID. Rename the workbench and retry.";

/** Resolve the explicit registry or its per-user default without touching the filesystem. */
export function registryPath(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(
    env.FORGE_UI_REGISTRY ||
      join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "forge-kit", "ui-registry.json"),
  );
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function pathValue(value: unknown): value is string {
  return typeof value === "string" && isAbsolute(value) && !value.includes("\0") && value === resolve(value);
}

function validService(value: unknown): value is RegistryService {
  return (
    record(value) &&
    value.host === uiHost &&
    typeof value.port === "number" &&
    Number.isInteger(value.port) &&
    value.port >= 1 &&
    value.port <= 65535 &&
    (value.kit_root === null || pathValue(value.kit_root)) &&
    (value.kit_version === null || (typeof value.kit_version === "string" && !!value.kit_version.trim()))
  );
}

function timestamp(value: unknown): boolean {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function slug(name: string): string {
  return (
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || fallbackId
  );
}

/** Detect IDs that disclose credentials directly or through a prior unsanitized name. */
function safeId(id: string, name: string, root: string): boolean {
  if (redactUiText(id) !== id) return false;
  const safeName = redactUiText(name);
  if (safeName === name) return true;
  const original = slug(name);
  if (slug(safeName) === original) return true;
  return id !== original && id !== original + "-" + sha256Hex(root).slice(0, 4);
}

function validInstance(value: unknown): value is Instance {
  return (
    record(value) &&
    typeof value.id === "string" &&
    /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value.id) &&
    typeof value.name === "string" &&
    !!value.name.trim() &&
    typeof value.root === "string" &&
    pathValue(value.root) &&
    safeId(value.id, value.name, value.root) &&
    timestamp(value.registered_at) &&
    timestamp(value.last_seen_at)
  );
}

/** Return a validated v1 snapshot. Missing files have empty defaults and cause no writes. */
export function readRegistry(path: string): Registry {
  return readRegistrySnapshot(path).registry;
}

/** Read registry content and a physical version from the same validated file binding. */
export function readRegistrySnapshot(path: string): { registry: Registry; revision: string } {
  let data: unknown;
  let revision: string;
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat)
      return {
        registry: {
          schema_version: 1,
          service: { host: uiHost, port: uiPort, kit_root: null, kit_version: null },
          instances: [],
        },
        revision: "missing",
      };
    if (!stat.isFile() || !(stat.mode & 0o444n)) throw new Error();
    const version = (value: typeof stat) =>
      [value.dev, value.ino, value.ctimeNs, value.mtimeNs, value.size].join(":");
    const bytes = withBoundRegularFile(path, stat, (fd) => readFileSync(fd));
    if (version(lstatSync(path, { bigint: true })) !== version(stat)) throw new Error();
    revision = version(stat) + ":" + sha256Hex(bytes);
    data = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error instanceof SyntaxError)
      throw new RegistryError("Invalid Forge UI registry JSON. Repair the file and retry.");
    throw new RegistryError("Cannot read Forge UI registry. Check the registry path and its permissions.");
  }
  if (!record(data) || data.schema_version !== 1)
    throw new RegistryError(
      "Unsupported Forge UI registry schema version. Check the registry and Forge version.",
    );
  if (!validService(data.service) || !Array.isArray(data.instances))
    throw new RegistryError("Invalid Forge UI registry fields. Repair the file and retry.");
  const ids = new Set<string>();
  const roots = new Set<string>();
  for (const instance of data.instances) {
    if (!validInstance(instance) || ids.has(instance.id) || roots.has(instance.root))
      throw new RegistryError("Invalid or duplicate Forge UI registry instance. Repair the file and retry.");
    ids.add(instance.id);
    roots.add(instance.root);
  }
  return { registry: { schema_version: 1, service: data.service, instances: data.instances }, revision };
}

/**
 * Serialize read/merge/rename with a sibling SQLite lock. The lock is released when
 * the connection closes or the process exits. The registry remains the only data store.
 */
function updateRegistry<T>(path: string, update: (registry: Registry) => T): T {
  try {
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const target = join(realpathSync(parent), basename(path));
    const lock = target + ".lock.sqlite";
    const entry = lstatSync(lock, { throwIfNoEntry: false });
    if (entry && !entry.isFile()) throw new Error();
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const db = new Database(lock, { create: true });
    try {
      db.run("PRAGMA busy_timeout = 5000;");
      db.run("BEGIN IMMEDIATE;");
      const registry = readRegistry(target);
      const previous = JSON.stringify(registry);
      const result = update(registry);
      if (JSON.stringify(registry) !== previous)
        atomicWriteFile(target, JSON.stringify(registry, null, 2) + "\n");
      return result;
    } finally {
      db.close();
    }
  } catch (error) {
    if (error instanceof RegistryError) throw error;
    throw new RegistryError(
      "Cannot update Forge UI registry. Check write permissions or retry if it is busy.",
    );
  }
}

/** Read the nearest workbench's canonical root and name, deriving a safe preview ID. */
export function previewInstance(root: string): Instance {
  try {
    const canonical = realpathSync(findWorkbenchRoot(root, true));
    const config = parseInstanceYaml(readRequired(localPath(canonical, ".workbench/workbench.yaml")));
    if (!record(config) || typeof config.name !== "string" || !config.name.trim()) throw new Error();
    const name = config.name;
    const preferredId = slug(name);
    const id = redactUiText(name) === name && safeId(preferredId, name, canonical) ? preferredId : fallbackId;
    const timestamp = new Date().toISOString();
    return {
      id,
      name,
      root: canonical,
      registered_at: timestamp,
      last_seen_at: timestamp,
    };
  } catch {
    throw new RegistryError("Cannot identify a workbench. Check the directory and its workbench.yaml name.");
  }
}

/** Insert or refresh an instance, preserving its original ID and time or rejecting an unsafe refresh. */
export function registerInstance(path: string, root: string): Instance {
  const next = previewInstance(root);
  return updateRegistry(path, (registry) => {
    const previous = registry.instances.find((instance) => instance.root === next.root);
    if (previous) {
      if (!safeId(previous.id, next.name, next.root)) throw new RegistryError(idAssignmentError);
      previous.name = next.name;
      previous.last_seen_at = new Date().toISOString();
      return previous;
    }
    const taken = (id: string) => registry.instances.some((instance) => instance.id === id);
    const collisionId = (id: string) => (taken(id) ? id + "-" + sha256Hex(next.root).slice(0, 4) : id);
    const candidate = collisionId(next.id);
    next.id = safeId(candidate, next.name, next.root) ? candidate : collisionId(fallbackId);
    if (!safeId(next.id, next.name, next.root) || taken(next.id)) throw new RegistryError(idAssignmentError);
    registry.instances.push(next);
    return next;
  });
}

function missing(error: unknown): boolean {
  return record(error) && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

/** Resolve a live workbench or the exact path of a root that has gone offline. */
export function registrationRoot(root: string): string {
  try {
    return realpathSync(findWorkbenchRoot(root, true));
  } catch {
    try {
      return realpathSync(root);
    } catch (error) {
      if (missing(error)) return resolve(root);
      throw new RegistryError("Cannot resolve the workbench directory. Check its path and permissions.");
    }
  }
}

/** Remove the matching root's registration and keep all workbench files. */
export function unregisterInstance(path: string, root: string): Instance | null {
  const target = registrationRoot(root);
  return updateRegistry(path, (registry) => {
    const index = registry.instances.findIndex((instance) => instance.root === target);
    return index < 0 ? null : registry.instances.splice(index, 1)[0];
  });
}

/** Check the root without interpreting access failures as a missing directory. */
export function instanceOnline(root: string): boolean | null {
  try {
    return statSync(root).isDirectory();
  } catch (error) {
    return missing(error) ? false : null;
  }
}

/** Remove only registrations whose directories are confirmed missing. */
export function physicalRootMissing(root: string): boolean {
  const absolute = resolve(root);
  let ancestor = parse(absolute).root;
  for (const segment of absolute.slice(ancestor.length).split(sep).filter(Boolean)) {
    ancestor = join(ancestor, segment);
    try {
      if (lstatSync(ancestor).isSymbolicLink()) return false;
    } catch (error) {
      return missing(error);
    }
  }
  return false;
}

/** Recheck physical absence under the registry write lock before removing registrations. */
export function pruneRegistry(path: string): Instance[] {
  if (!readRegistry(path).instances.some((instance) => physicalRootMissing(instance.root))) return [];
  return updateRegistry(path, (registry) => {
    const removed: Instance[] = [];
    registry.instances = registry.instances.filter((instance) => {
      if (!physicalRootMissing(instance.root)) return true;
      removed.push(instance);
      return false;
    });
    return removed;
  });
}

/** Persist the installed service metadata alongside the current registrations. */
export function setRegistryService(path: string, service: RegistryService): void {
  if (!validService(service)) throw new RegistryError("Invalid Forge UI service settings.");
  updateRegistry(path, (registry) => {
    registry.service = service;
  });
}
