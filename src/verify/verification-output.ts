import { basename, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { redactArguments, redactSecrets, sensitiveKey } from "../shared/redact";
import { atomicWriteFile } from "../shared/fs-safe";
import { VerificationInputError } from "./execution/verification-preflight";
import { findWorkbenchRoot, parseYamlFile } from "../workbench/config";

type VerificationReportOptions = { cwd?: string; repo?: string; doctorProjection?: boolean };

/** Sanitize a report copy while retaining its local runtime source and evidence references. */
export function verificationOutput(options: VerificationReportOptions) {
  let root = "";
  const repositories = new Set<string>();
  if (options.repo && options.repo !== ".") repositories.add(options.repo);
  try {
    root = options.doctorProjection && options.cwd ? options.cwd : findWorkbenchRoot(options.cwd);
    const repos = parseYamlFile<{ repos?: unknown }>(join(root, ".workbench", "workbench.yaml"))?.repos;
    if (Array.isArray(repos))
      for (const repo of repos) if (typeof repo === "string" && repo !== ".") repositories.add(repo);
  } catch {
    // Invalid configuration must still produce a sanitized diagnostic.
  }
  const repositoryLabels = new Map<string, string>();
  for (const [index, repo] of [...repositories].entries()) {
    const label = options.doctorProjection ? `[repository ${index + 1}]` : "[repository]";
    if (!repositories.has(basename(repo))) repositoryLabels.set(basename(repo), label);
    repositoryLabels.set(repo, label);
  }
  const identifiers = [...repositoryLabels.keys()].filter(Boolean).sort((a, b) => b.length - a.length);
  const escapePattern = (value: string) => value.replace(/[.*+?^$\{\}()|[\]\\]/g, "\\$&");
  const nameBoundary = "\\p{L}\\p{N}_-";
  const names = identifiers.length
    ? new RegExp(
        `(?<![${nameBoundary}])(?:${identifiers.map(escapePattern).join("|")})(?![${nameBoundary}])`,
        "gu",
      )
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
  const doctorRoots = options.doctorProjection
    ? [...new Set([root, options.cwd && resolve(options.cwd)])].filter((path): path is string =>
        Boolean(path && path !== "/"),
      )
    : [];

  function redactRepositoryNames(value: string, localDiagnostic: boolean) {
    return names
      ? value.replace(names, (match, offset: number, full: string) =>
          localDiagnostic && /(?:action|stage) ["']?$/i.test(full.slice(0, offset))
            ? match
            : repositoryLabels.get(match)!,
        )
      : value;
  }

  function clean(value: string, relativeInputs: readonly string[] = [], localDiagnostic = false) {
    let text = redactSecrets(value);
    const paths: string[] = [];
    const protect = (path: string) => {
      paths.push(path);
      return "\u0001" + (paths.length - 1) + "\u0002";
    };
    for (const input of relativeInputs) {
      // Protect only complete, structured relative input operands in diagnostics.
      if (/^(?:\/|~[\\/]|[A-Za-z]:[\\/]|\\\\)|[\r\n]/.test(input)) continue;
      const path = redactSecrets(input);
      const operand = new RegExp(`(?<=: |, )${escapePattern(path)}(?=$|[,;\\r\\n])`, "g");
      text = text.replace(operand, protect);
    }
    if (logPattern)
      text = text.replace(logPattern, (_match, path: string) =>
        protect(localDiagnostic ? path : redactRepositoryNames(path, false)),
      );
    for (const path of doctorRoots) text = text.replaceAll(path + "/", "./").replaceAll(path, "<workbench>");
    for (const path of privateRoots) text = text.replaceAll(path, "[redacted path]");
    // Paths in quoted diagnostics can contain spaces; ordinary stack traces and
    // argv use bare absolute path tokens. Relative diagnostic paths remain visible.
    text = text
      .replace(/(["'])(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)[^"'\n]*\1/gi, "$1[redacted path]$1")
      .replace(/\bfile:\/\/\/[^\s"'<>()[\]{},;:]+/gi, "[redacted path]")
      .replace(
        /(?<![\p{L}\p{N}\p{M}_./:~%-])(?:\/[\p{L}\p{N}_.~%-]+)+[^\s"'<>()[\]{},;:]*/gu,
        "[redacted path]",
      )
      .replace(/(?<![\w/])(?:~[\\/]|[A-Za-z]:[\\/]|\\\\)[^\s"'<>()[\]{},;]+/g, "[redacted path]");
    text = text.replace(/(?:\[redacted path\]){2,}/g, "[redacted path]");
    text = redactRepositoryNames(text, localDiagnostic);
    return text.replace(/\u0001(\d+)\u0002/g, (match, index) => paths[Number(index)] ?? match);
  }

  function project(value: unknown, key?: string): unknown {
    if (key && sensitiveKey(key)) return "***";
    if (typeof value === "string") {
      if (key === "checkout") return "[redacted path]";
      if (key === "log_path" && logPattern) {
        const matched = value.match(logPattern);
        if (matched?.[0] === value)
          return redactRepositoryNames(redactSecrets(value.slice(root.length + 1)), false);
      }
      if (key === undefined && /^(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)/i.test(value))
        return "[redacted path]";
      return clean(value);
    }
    if (Array.isArray(value)) {
      const items =
        (key === "command" || key === "argv") && value.every((item) => typeof item === "string")
          ? redactArguments(value)
          : value;
      return items.map((item) => project(item));
    }
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([name, item]) => [
          redactRepositoryNames(redactSecrets(name), false),
          project(item, name),
        ]),
      );
    return value;
  }

  return {
    project<T>(value: T): T {
      return project(value) as T;
    },
    error(error: unknown) {
      const cause = error instanceof Error ? error.cause : undefined;
      const inputError = error instanceof VerificationInputError ? error : cause;
      return new Error(
        clean(
          error instanceof Error ? error.message : String(error),
          inputError instanceof VerificationInputError ? inputError.relativeInputs : undefined,
          true,
        ),
      );
    },
  };
}

/** Publish a sanitized report as JSON without altering local runtime output or ledger evidence. */
export function writeVerificationReport(
  file: string,
  value: unknown,
  options: VerificationReportOptions,
): void {
  atomicWriteFile(file, JSON.stringify(verificationOutput(options).project(value), null, 2) + "\n");
}
