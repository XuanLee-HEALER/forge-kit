import { basename, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { redactArguments, redactSecrets } from "../shared/redact";
import { findWorkbenchRoot, parseYamlFile } from "../workbench/config";

/** Sanitize the CLI projection only; ledger and failure-parser references retain their original values. */
export function verificationOutput(options: { cwd?: string; repo?: string }) {
  let root = "";
  const repositories = new Set<string>();
  if (options.repo && options.repo !== ".") repositories.add(options.repo);
  try {
    root = findWorkbenchRoot(options.cwd);
    const repos = parseYamlFile<{ repos?: unknown }>(join(root, ".workbench", "workbench.yaml"))?.repos;
    if (Array.isArray(repos))
      for (const repo of repos) if (typeof repo === "string" && repo !== ".") repositories.add(repo);
  } catch {
    // Invalid configuration must still produce a sanitized diagnostic.
  }
  const identifiers = [...new Set([...repositories].flatMap((repo) => [repo, basename(repo)]))]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length);
  const escapePattern = (value: string) => value.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
  const names = identifiers.length
    ? new RegExp("(?<![\\w.-])(?:" + identifiers.map(escapePattern).join("|") + ")(?![\\w.-])", "g")
    : undefined;

  const logPattern = root
    ? new RegExp(
        escapePattern(root) + '/(\\.workbench/(?:runs|logs)/[^\\r\\n"\x27<>]*?verify-[a-f0-9-]{36}\\.log)',
        "g",
      )
    : undefined;

  const localRoots = new Set<string>();
  for (const path of [root, options.cwd && resolve(options.cwd), homedir(), tmpdir()]) {
    if (!path || path === "/") continue;
    localRoots.add(path);
    try {
      localRoots.add(realpathSync(path));
    } catch {
      // Path may have been removed by verification cleanup.
    }
  }
  const privateRoots = [...localRoots].sort((a, b) => b.length - a.length);

  function clean(value: string) {
    let text = redactSecrets(value);
    const logs: string[] = [];
    if (logPattern)
      text = text.replace(logPattern, (_match, path: string) => {
        logs.push(path);
        return "\u0001" + (logs.length - 1) + "\u0002";
      });
    for (const path of privateRoots) text = text.replaceAll(path, "[redacted path]");
    // Paths in quoted diagnostics can contain spaces; ordinary stack traces and
    // argv use bare absolute path tokens. Relative diagnostic paths remain visible.
    text = text
      .replace(/(["'])(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)[^"'\n]*\1/gi, "$1[redacted path]$1")
      .replace(/\bfile:\/\/\/[^\s"'<>()[\]{},;:]+/gi, "[redacted path]")
      .replace(/(?<![\w./:~%-])(?:\/[\p{L}\p{N}_.~%-]+)+[^\s"'<>()[\]{},;:]*/gu, "[redacted path]")
      .replace(/(?<![\w/])(?:~[\\/]|[A-Za-z]:[\\/]|\\\\)[^\s"'<>()[\]{},;]+/g, "[redacted path]");
    text = text.replace(/(?:\[redacted path\]){2,}/g, "[redacted path]");
    if (names)
      text = text.replace(names, (match, offset: number, full: string) =>
        /(?:action|stage) ["']?$/i.test(full.slice(0, offset)) ? match : "[repository]",
      );
    return text.replace(/\u0001(\d+)\u0002/g, (match, index) => logs[Number(index)] ?? match);
  }

  function project(value: unknown, key?: string): unknown {
    if (typeof value === "string") {
      if (key === "stage" || key === "action" || key === "task_id" || key === "id") return value;
      if (key === "checkout") return "[redacted path]";
      if (key === "log_path" && logPattern) {
        const matched = value.match(logPattern);
        if (matched?.[0] === value) return value.slice(root.length + 1);
      }
      if (key === undefined && /^(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)/i.test(value))
        return "[redacted path]";
      return clean(value);
    }
    if (Array.isArray(value)) {
      const items =
        key === "command" && value.every((item) => typeof item === "string") ? redactArguments(value) : value;
      return items.map((item) => project(item));
    }
    if (value && typeof value === "object")
      return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, project(item, name)]));
    return value;
  }

  return {
    project<T>(value: T): T {
      return project(value) as T;
    },
    error(error: unknown) {
      return new Error(clean(error instanceof Error ? error.message : String(error)));
    },
  };
}
