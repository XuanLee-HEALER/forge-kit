import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isPathWithin } from "../shared/fs-safe";
import { observePath } from "../shared/read-observer";
import type { GitRunResult } from "./git";
import { type BoundRead, catalogLimit, changePath, resolveRelativeGitPath, unavailable } from "./read-inputs";
import { systemInputPaths } from "./read-system-inputs";

/** Parse only verified bytes from an enabled user or system configuration, without includes. */
function checkConversionConfig(scope: BoundRead, dir: string, path: string) {
  const diagnostic = "Global Git conversion configuration cannot be matched safely.";
  const stat = scope.track(path);
  if (!stat) return;
  if (!stat.isFile() || !(stat.mode & 0o444n) || stat.size > BigInt(catalogLimit))
    return unavailable(diagnostic);
  const bytes = scope.read(path);
  if (!bytes || bytes.byteLength > catalogLimit) return unavailable(diagnostic);
  const read = scope.inspect(
    dir,
    [
      "config",
      "--file",
      "-",
      "--no-includes",
      "--name-only",
      "--get-regexp",
      "^(include(if)?\\.|core\\.(attributesfile|autocrlf|eol|safecrlf|checkroundtripencoding)$|filter\\.)",
    ],
    { maxBuffer: catalogLimit, stdin: bytes },
  );
  if (read.code !== 1 || read.stdout || read.stderr || read.termination || read.outputLimitExceeded)
    return unavailable(diagnostic);
  scope.track(path);
}

/** Normalize with Git only when hash semantics can be proved without invoking a clean filter. */
export function hashLockedPaths(scope: BoundRead, dir: string, paths: string[]): GitRunResult {
  const { common, privateDir } = scope.repo(dir);
  const systemConfigEnabled =
    process.env.GIT_CONFIG_NOSYSTEM !== "1" && process.env.GIT_CONFIG_SYSTEM !== "/dev/null";
  const globalConfigEnabled = process.env.GIT_CONFIG_GLOBAL !== "/dev/null";
  if (
    Object.keys(process.env).some((key) => /^GIT_(?:CONFIG(?:_COUNT|_PARAMETERS)?|ATTR_SOURCE)$/.test(key)) ||
    (globalConfigEnabled && process.env.GIT_CONFIG_GLOBAL) ||
    (systemConfigEnabled && process.env.GIT_CONFIG_SYSTEM)
  )
    return unavailable("Inherited Git conversion settings cannot be matched safely.");
  scope.track(join(common, "info", "attributes"));
  const config = scope.inspect(dir, ["config", "--no-includes", "--null", "--list"]);
  if (config.code) return unavailable("Git conversion configuration is unreadable.");
  const configEntries = new Map(
    config.stdout
      .split("\0")
      .filter(Boolean)
      .map((entry) => {
        const split = entry.indexOf("\n");
        return split < 0 ? [entry, "true"] : [entry.slice(0, split), entry.slice(split + 1)];
      }),
  );
  const userConfig = globalConfigEnabled
    ? [
        join(homedir(), ".gitconfig"),
        join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "config"),
      ]
    : [];
  for (const path of userConfig) checkConversionConfig(scope, dir, path);
  if (systemConfigEnabled) {
    for (const path of systemInputPaths("gitconfig")) {
      const { physical } = scope.trackSystem(path);
      checkConversionConfig(scope, dir, physical);
      scope.trackSystem(path);
    }
  }
  if (process.env.GIT_ATTR_NOSYSTEM !== "1") {
    for (const path of systemInputPaths("gitattributes")) {
      if (scope.trackSystem(path).stat) return unavailable("System Git attributes cannot be matched safely.");
    }
  }
  const attr = configEntries.get("core.attributesfile");
  if (attr && attr !== "/dev/null") return unavailable("Custom Git attributes cannot be matched safely.");
  if (
    !attr &&
    scope.track(join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "git", "attributes"))
  )
    return unavailable("Global Git attributes cannot be matched safely.");
  // Track the index and all worktree attribute inputs before Git evaluates them.
  scope.track(join(privateDir, "index"));
  const files = paths.map((path) => {
    const full = resolveRelativeGitPath(dir, path);
    if (!full) return unavailable("A locked test path is unsafe.");
    for (let parent = dirname(full); isPathWithin(dir, parent); parent = dirname(parent)) {
      const attrs = join(parent, ".gitattributes");
      if (scope.track(attrs)?.isFile()) observePath(attrs, "content");
      if (parent === dir) break;
    }
    const bytes = scope.read(full);
    if (!bytes) return unavailable("A locked test changed during the read.");
    return bytes;
  });
  const attributeNames = ["filter", "text", "crlf", "eol", "ident", "working-tree-encoding"];
  const attrs = scope.inspect(dir, ["check-attr", "-z", ...attributeNames, "--", ...paths]);
  const fields = attrs.stdout.split("\0");
  if (attrs.code || fields.length !== 1 + paths.length * attributeNames.length * 3 || fields.at(-1))
    return unavailable("Git attributes are unreadable.");
  const objectFormat = scope.inspect(dir, ["rev-parse", "--show-object-format"]).stdout.trim();
  if (!["sha1", "sha256"].includes(objectFormat)) return unavailable("Git object format is unknown.");
  const ids = files.map((bytes, index) => {
    const attributes = attributeNames.map((name, col) => {
      const i = 3 * (index * attributeNames.length + col);
      if (fields[i] !== paths[index] || fields[i + 1] !== name)
        return unavailable("Git attributes are ambiguous.");
      return fields[i + 2];
    });
    const [filter, text, crlf, eol, ident, encoding] = attributes;
    const set = (value: string) => value !== "unspecified" && value !== "unset";
    if (set(filter) || set(encoding) || (set(ident) && bytes.includes("$Id:")))
      return unavailable("An external or unsupported Git normalization applies to a locked test.");
    let normalized = bytes;
    const auto = configEntries.get("core.autocrlf")?.toLowerCase() ?? "false";
    const safeCrlf = configEntries.get("core.safecrlf")?.toLowerCase();
    const binary = text === "unset" || (text === "unspecified" && crlf === "unset");
    if (!binary && safeCrlf && !["false", "no", "off", "0", "warn"].includes(safeCrlf))
      return unavailable("Git safe CRLF settings cannot be matched safely.");
    if (bytes.includes("\r\n")) {
      if (binary) {
        // Binary paths deliberately bypass line-ending conversion.
      } else if (
        text === "set" ||
        (text === "unspecified" && (eol === "lf" || eol === "crlf" || crlf === "set" || crlf === "input"))
      ) {
        normalized = Buffer.from(bytes.toString("latin1").replaceAll("\r\n", "\n"), "latin1");
      } else if (
        text !== "unspecified" ||
        crlf !== "unspecified" ||
        eol !== "unspecified" ||
        !["false", "no", "off", "0"].includes(auto)
      ) {
        return unavailable("Index-dependent Git line ending normalization cannot be verified safely.");
      }
    }
    return createHash(objectFormat)
      .update("blob " + normalized.length + "\0")
      .update(normalized)
      .digest("hex");
  });
  return { code: 0, stdout: ids.join("\n") + "\n", stderr: "" };
}

/** Read one pathname without admitting any other configuration into the ignore command. */
function configuredExcludes(scope: BoundRead, dir: string, path?: string): string | undefined {
  const result = scope.inspect(
    dir,
    [
      "config",
      ...(path ? ["--file", path] : []),
      "--no-includes",
      "--null",
      "--path",
      "--get",
      "core.excludesFile",
    ],
    { maxBuffer: catalogLimit },
  );
  if (result.stderr || result.code > 1 || result.termination || result.outputLimitExceeded)
    return unavailable("Git ignore configuration could not be verified.");
  if (result.code === 1) return undefined;
  if (!result.stdout.endsWith("\0")) return unavailable("Git ignore configuration could not be verified.");
  return result.stdout.slice(0, -1);
}

/** Only the service user's global configuration can select an excludes file outside the checkout. */
function globalExcludes(scope: BoundRead, dir: string, home: string, xdgGit: string): string | undefined {
  const override = process.env.GIT_CONFIG_GLOBAL;
  const paths = override === undefined ? [join(home, ".gitconfig"), join(xdgGit, "config")] : [override];
  for (const path of paths) {
    if (path === "/dev/null") continue;
    if (!isAbsolute(path)) return unavailable("Git ignore configuration could not be verified.");
    const file = resolve(path);
    const stat = scope.track(file);
    if (!stat) continue;
    if (!stat.isFile()) return unavailable("Git ignore configuration could not be verified.");
    observePath(file, "content");
    const excludes = configuredExcludes(scope, dir, file);
    if (excludes !== undefined) return excludes ? resolve(dir, excludes) : "";
  }
}

/** Bind ignore rules to the checkout and the request's existing offline Git policy. */
export function observeIgnoreInputs(scope: BoundRead, dir: string, stdin: Uint8Array | undefined) {
  const { common } = scope.repo(dir);
  const paths = Buffer.from(stdin ?? [])
    .toString()
    .split("\0");
  const rules = new Set([join(common, "info", "exclude")]);
  if (paths.pop() !== "" || !paths.length) return unavailable("The Git ignore input is invalid.");
  for (const raw of paths) {
    const path = raw.slice(2);
    if (!raw.startsWith("./") || !changePath(path))
      return unavailable("A Git ignore path cannot be verified.");
    for (let parent = dirname(join(dir, path)); ; parent = dirname(parent)) {
      rules.add(join(parent, ".gitignore"));
      if (parent === dir) break;
    }
  }
  const excludes = configuredExcludes(scope, dir);
  let globals: string | undefined;
  if (excludes !== undefined) {
    const path = resolve(dir, excludes);
    if (!isPathWithin(dir, path) && !isPathWithin(common, path))
      return unavailable("A Git excludes file is outside the verified checkout.");
    rules.add(path);
  } else {
    const home = process.env.HOME ?? homedir();
    const xdgGit = join(process.env.XDG_CONFIG_HOME ?? join(home, ".config"), "git");
    globals = globalExcludes(scope, dir, home, xdgGit);
    if (globals !== "" && globals !== "/dev/null") rules.add(globals ?? join(xdgGit, "ignore"));
  }
  for (const file of rules) {
    const stat = scope.track(file);
    if (stat && file === globals && !stat.isFile())
      return unavailable("Git ignore configuration could not be verified.");
    if (stat?.isFile()) observePath(file, "content");
  }
  return globals;
}
