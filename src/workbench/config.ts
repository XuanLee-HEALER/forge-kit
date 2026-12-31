import { normalizeDbHosts } from "../shared/db-host";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "../shared/read-observer";
import { dirname, join, relative, resolve } from "node:path";
import { parseYamlText } from "../shared/yaml";

export {
  efforts,
  reviewRoles,
  reviewModelRoles,
  type ReviewRole,
  type ModelPrice,
  type ModelsConfig,
  decodeModelsConfig,
  reviewRoleModel,
  loadModelsConfig,
} from "./models-config";
export { type ShipPolicy, shipGlob, loadShipPolicy } from "./ship-policy";
export interface ProdDbTarget {
  name: string;
  engine?: "postgres" | "mysql" | "clickhouse" | string;
  host: string;
}

export interface LedgerConfig {
  enabled: boolean;
  retention_days: number;
  exempt_max_files: number;
  exempt_max_lines: number;
  exempt_allowed_globs: string[];
  protected_code_globs: string[];
}

export interface GuardConfig {
  prod_db_hosts: string[];
  prod_db_targets: ProdDbTarget[];
  require_prod_db_hosts: boolean;
  protected_branches: string[];
  allow_protected_ff: string[];
  prod_tag_patterns: string[];
  custom_block_patterns?: string[];
  sensitive_infra_patterns: string[];
  block_shared_worktree_ops: boolean;
  block_ledger_direct_edits: boolean;
}

export interface WorkbenchConfig {
  name: string;
  git_org?: string;
  repos: string[];
  ledger: LedgerConfig;
  guard: GuardConfig;
  hasPrTemplate?: true;
  hasCommitPolicy?: true;
}
export interface DbCredentialPair {
  user: string;
  password?: string;
}

export function isProductionDb(name: string, entry: DbEnvEntry, hosts: string[]) {
  return /prod/i.test(name) || normalizeDbHosts(entry.host ?? "").some((host) => hosts.includes(host));
}

export interface DbEnvEntry {
  ro?: DbCredentialPair;
  rw?: DbCredentialPair;
  host?: string;
  port?: number;
  user?: string;
  password?: string;
  database?: string;
  sslmode?: string;
  engine?: string;
}

const DEFAULT_LEDGER: LedgerConfig = {
  enabled: true,
  retention_days: 90,
  exempt_max_files: 3,
  exempt_max_lines: 40,
  exempt_allowed_globs: ["*.md", "*.txt", "docs/**", "*.example", ".gitignore"],
  protected_code_globs: ["*.go", "*.ts", "*.tsx", "*.js", "*.jsx", "*.svelte", "*.py", "*.sql", "*.proto"],
};

const defaultSensitiveInfraPatterns = ["^redis-cli\\b.*\\b(?:flushdb|flushall|shutdown|config\\s+set)\\b"];

/** Test whether the instance uses the built-in infrastructure policy, including kubectl argument parsing. */
export function usesDefaultSensitiveInfraPolicy(guard: GuardConfig): boolean {
  return guard.sensitive_infra_patterns === defaultSensitiveInfraPatterns;
}

const DEFAULT_GUARD: GuardConfig = {
  custom_block_patterns: [],
  // Inherit historical credential and destructive infrastructure protections unless configured.
  sensitive_infra_patterns: defaultSensitiveInfraPatterns,
  prod_db_hosts: [],
  prod_db_targets: [],
  require_prod_db_hosts: false,
  protected_branches: ["main", "master"],
  allow_protected_ff: [],
  prod_tag_patterns: ["^release-v", "^v[0-9]+\\.[0-9]+\\.[0-9]+"],
  block_shared_worktree_ops: true,
  block_ledger_direct_edits: true,
};

/**
 * Find the nearest marked workbench from the requested directory, or return the resolved start
 * when no marker is found. Implicit searches can use the environment override or installed
 * entry fallback. An explicit target must exist as a directory.
 */
export function findWorkbenchRoot(startDir?: string, explicitTarget = false): string {
  return resolveWorkbenchRoot(startDir, explicitTarget).root;
}

/** Preserve the lexical input that selected the resolved workbench, including the installed fallback. */
export function resolveWorkbenchRoot(
  startDir?: string,
  explicitTarget = false,
): { root: string; originalRoot: string } {
  const explicit = process.env.FORGE_WORKBENCH_ROOT;
  if (!explicitTarget && explicit && existsSync(explicit)) {
    return { root: realpathSync(explicit), originalRoot: resolve(explicit) };
  }

  const originalRoot = resolve(startDir ?? process.cwd());
  let cur = originalRoot;
  if (explicitTarget && !statSync(cur, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("Workbench target is not a directory: " + cur);
  if (existsSync(cur)) {
    try {
      cur = realpathSync(cur);
    } catch {
      // Keep resolved path when realpath fails.
    }
  }

  while (true) {
    if (
      existsSync(join(cur, ".workbench", "workbench.yaml")) ||
      existsSync(join(cur, ".workbench", "kit-lock.json"))
    ) {
      return { root: cur, originalRoot };
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  // Fallback: script located at <workbench>/.workbench/bin/*.js
  // Compensate for the extra src/workbench level when running from source.
  const candidate = resolve(import.meta.dir, import.meta.file === "config.ts" ? "../../.." : "../..");
  if (
    !explicitTarget &&
    (existsSync(join(candidate, ".workbench", "workbench.yaml")) ||
      existsSync(join(candidate, ".workbench", "kit-lock.json")))
  ) {
    return { root: realpathSync(candidate), originalRoot: candidate };
  }

  return { root: originalRoot, originalRoot };
}

export function parseYamlFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return null;
  return parseYamlText(raw) as T;
}

export function parseTomlFile<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  const raw = readFileSync(filePath, "utf8");
  if (!raw.trim()) return null;
  return Bun.TOML.parse(raw) as T;
}

export function repoCardPath(root: string, repo: string): string {
  return repo === "." ? join(root, ".workbench/root-repo.md") : join(root, ".workbench/repos", repo + ".md");
}

export function canonicalRepoPath(root: string, repo: string): string {
  const path = resolve(root, repo);
  return existsSync(path)
    ? relative(realpathSync(root), realpathSync(path)) || "."
    : relative(resolve(root), path) || ".";
}

function validatePolicySection(file: string, section: "guard" | "ledger", fields: unknown) {
  if (fields === undefined) return;
  const location = file + " " + section;
  if (!fields || typeof fields !== "object" || Array.isArray(fields))
    throw new Error(location + " must be a mapping");
  const defaults = section === "guard" ? DEFAULT_GUARD : DEFAULT_LEDGER;
  const other = section === "guard" ? "ledger" : "guard";
  const otherDefaults = section === "guard" ? DEFAULT_LEDGER : DEFAULT_GUARD;
  for (const [key, value] of Object.entries(fields)) {
    const label = location + "." + key;
    if (!Object.hasOwn(defaults, key)) {
      const hint = Object.hasOwn(otherDefaults, key)
        ? "move it to " + other + "." + key
        : "supported fields: " + Object.keys(defaults).join(", ");
      throw new Error("Unknown field " + label + "; " + hint);
    }
    if (key === "prod_db_targets") {
      if (!Array.isArray(value)) throw new Error(label + " must be a list of database targets");
      for (const [index, target] of value.entries()) {
        const path = label + "[" + index + "]";
        if (!target || typeof target !== "object" || Array.isArray(target))
          throw new Error(path + " must be a mapping");
        if (typeof target.host !== "string" || !target.host.trim())
          throw new Error(path + ".host must be a nonempty string");
        for (const [field, setting] of Object.entries(target)) {
          if (!["host", "name", "engine"].includes(field))
            throw new Error("Unknown field " + path + "." + field);
          if (typeof setting !== "string") throw new Error(path + "." + field + " must be a string");
        }
      }
      continue;
    }
    const defaultValue: unknown = Reflect.get(defaults, key);
    if (typeof defaultValue === "boolean" && typeof value !== "boolean")
      throw new Error(label + " must be a boolean");
    if (typeof defaultValue === "number" && (!Number.isSafeInteger(value) || Number(value) < 0))
      throw new Error(label + " must be a nonnegative integer");
    if (!Array.isArray(defaultValue)) continue;
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
      throw new Error(label + " must be a string list");
    if (
      key === "prod_tag_patterns" ||
      key === "custom_block_patterns" ||
      key === "sensitive_infra_patterns"
    ) {
      for (const [index, pattern] of value.entries()) {
        try {
          new RegExp(pattern);
        } catch {
          throw new Error(label + "[" + index + "] contains an invalid regular expression");
        }
      }
    }
  }
}

/** Drop the retired host capability hint when reading an older private instance file. */
export function deliverySettings(raw: Record<string, unknown>): Record<string, unknown> {
  const { atomic_pr_hosts: _retiredHostHint, ...settings } = raw;
  return settings;
}

export function loadWorkbenchConfig(root: string): WorkbenchConfig {
  const file = join(root, ".workbench", "workbench.yaml");
  const raw = parseYamlFile<Partial<WorkbenchConfig> & { extensions?: unknown }>(file);
  validatePolicySection(file, "guard", raw?.guard);
  validatePolicySection(file, "ledger", raw?.ledger);
  const ledgerRaw: Partial<LedgerConfig> = raw?.ledger ?? {};
  const guardRaw: Partial<GuardConfig> = raw?.guard ?? {};
  const extensions = raw?.extensions;
  const hasCommitPolicy =
    extensions !== null && typeof extensions === "object" && Object.hasOwn(extensions, "commit_policy");
  const hasPrTemplate =
    extensions !== null && typeof extensions === "object" && Object.hasOwn(extensions, "pr_template");
  return {
    name: raw?.name || "workbench",
    git_org: raw?.git_org,
    repos: Array.isArray(raw?.repos) ? raw.repos.map((repo) => canonicalRepoPath(root, String(repo))) : [],
    ledger: { ...DEFAULT_LEDGER, ...ledgerRaw },
    guard: {
      ...DEFAULT_GUARD,
      ...guardRaw,
      prod_db_targets: (guardRaw.prod_db_targets ?? []).map((target) => ({
        name: target.name || target.host,
        engine: target.engine || undefined,
        host: target.host,
      })),
    },
    ...(hasPrTemplate && { hasPrTemplate: true }),
    ...(hasCommitPolicy && { hasCommitPolicy: true }),
  };
}

const dbEnvironmentFiles = [".workbench/env/environments.json", ".agents/skills/dbop/environments.json"];

function dbConfigPath(root: string, rel: string) {
  let path = root;
  const file = join(root, rel);
  for (const part of rel.split("/")) {
    path = join(path, part);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return undefined;
    if (st.isSymbolicLink())
      throw new Error(`DB configuration at ${file} contains a symlink at ${path}; use a local regular file`);
    if (path !== file && (!st.isDirectory() || !(st.mode & 0o111)))
      throw new Error(`Unreadable DB configuration directory ${path} for ${file}; check permissions`);
    if (path === file && (!st.isFile() || !(st.mode & 0o444)))
      throw new Error(`Unreadable DB configuration file ${file}; check type and permissions`);
  }
  return file;
}

function readDbEnvironmentFile(path: string): Record<string, DbEnvEntry> {
  // Parser excerpts and arbitrary JSON keys can both contain credentials. Only report schema fields and ordinal.
  const bytes = readFileSync(path, "utf8");
  let data: unknown;
  try {
    data = JSON.parse(bytes);
  } catch {
    throw new Error(`Failed to parse DB environments file ${path}; correct the JSON syntax`);
  }
  const object = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  if (!object(data))
    throw new Error(`Invalid DB configuration ${path}; expected an object of named environments`);
  for (const [index, [name, entry]] of Object.entries(data).entries()) {
    const label = `${path} entry ${index + 1}`;
    if (!name.trim() || !object(entry))
      throw new Error(`Invalid DB configuration at ${label}; expected a named object`);
    for (const field of ["host", "database", "sslmode", "engine", "user", "password"]) {
      if (Object.hasOwn(entry, field) && typeof entry[field] !== "string")
        throw new Error(`Invalid DB configuration at ${label}.${field}; expected a string`);
    }
    if (!["host", "user", "ro", "rw"].some((field) => Object.hasOwn(entry, field)))
      throw new Error(`Invalid DB configuration at ${label}; provide a database host or account`);
    for (const field of ["host", "user"]) {
      if (typeof entry[field] === "string" && !entry[field].trim())
        throw new Error(`Invalid DB configuration at ${label}.${field}; expected a nonempty string`);
    }
    if (
      Object.hasOwn(entry, "port") &&
      (typeof entry.port !== "number" ||
        !Number.isInteger(entry.port) ||
        entry.port < 1 ||
        entry.port > 65535)
    )
      throw new Error(`Invalid DB configuration at ${label}.port; expected a valid numeric port`);
    for (const field of ["ro", "rw"]) {
      if (!Object.hasOwn(entry, field)) continue;
      const pair = entry[field];
      if (
        !object(pair) ||
        typeof pair.user !== "string" ||
        !pair.user.trim() ||
        (Object.hasOwn(pair, "password") && typeof pair.password !== "string")
      )
        throw new Error(
          `Invalid DB configuration at ${label}.${field}; provide a user and an optional string password`,
        );
    }
  }
  return data as Record<string, DbEnvEntry>;
}

export function loadDbEnvironments(
  root: string,
  opts?: { strict?: boolean; validateShadowed?: boolean },
): Record<string, DbEnvEntry> {
  let effective: Record<string, DbEnvEntry> | undefined;
  try {
    for (const rel of dbEnvironmentFiles) {
      const path = dbConfigPath(root, rel);
      if (!path) continue;
      const entries = readDbEnvironmentFile(path);
      effective ??= entries;
      if (!opts?.validateShadowed) break;
    }
  } catch (error) {
    if (opts?.strict) throw error;
  }
  return effective ?? {};
}

export function collectProdDbHosts(
  root: string,
  cfg: WorkbenchConfig,
  opts?: { strict?: boolean },
): string[] {
  return productionHosts(cfg, loadDbEnvironments(root, opts));
}

export function productionHosts(cfg: WorkbenchConfig, envs: Record<string, DbEnvEntry>) {
  const values = [...cfg.guard.prod_db_hosts, ...cfg.guard.prod_db_targets.map((t) => t.host)];
  for (const [key, entry] of Object.entries(envs)) {
    if (/prod/i.test(key) && entry?.host) values.push(entry.host);
  }
  return [...new Set(values.flatMap(normalizeDbHosts).filter(Boolean))];
}
