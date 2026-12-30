import { basename, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { safeNonInheritedDiagnostic } from "../verification-contracts/non-inherited-diagnostics";
import { redactArguments, redactSecrets, sensitiveKey } from "../shared/redact";
import { atomicWriteFile } from "../shared/fs-safe";
import { VerificationInputError } from "./execution/verification-preflight";
import { canonicalRepoPath, findWorkbenchRoot, parseYamlFile } from "../workbench/config";

type VerificationReportOptions = { cwd?: string; repo?: string; doctorProjection?: boolean };

const reportTerminalControls = new RegExp(
  String.raw`(?:\u001b\][\s\S]*?(?:\u0007|\u001b\u005c|\u009c))|[\u001b\u009b][[\]()#;?]*(?:\d{1,4}(?:[;:]\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]`,
  "g",
);

// These are structural fields of the verify and doctor reports. An incidental
// name overlap with a repository must not change the JSON contract.
const reportFields = new Set([
  "ok",
  "task_id",
  "evidence_seq",
  "head",
  "results",
  "executed_count",
  "reused_count",
  "skipped_count",
  "blocked_stages",
  "id",
  "reason",
  "blocked_by",
  "stage",
  "kind",
  "action",
  "command",
  "argv",
  "exit_code",
  "termination",
  "attempts",
  "flaky_recovered",
  "output_excerpt",
  "output_sha256",
  "output_boundary",
  "log_path",
  "checkout",
  "version",
  "sha256",
  "options_sha256",
  "reused",
  "reused_from_sha",
  "reused_from_seq",
  "non_inherited_reason",
  "non_inherited_detail",
  "incremental_policy_sha256",
  "incremental_execution_sha256",
  "failure_fingerprint",
  "failure_parser_input_over_limit",
  "waiver_id",
  "waiver_approval_seq",
  "targeted_seq",
  "stdout",
  "stderr",
  "log",
  "diagnostics",
  "root",
  "issues",
  "level",
  "check",
  "message",
  "extension_hints",
  "extension",
  "scope",
  "why",
  "contract_cmd",
  "rex",
  "hooks_trust",
  "checked",
  "trustedCount",
  "totalCount",
  "hooksPath",
  "hint",
]);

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

  // Resolve configured path aliases only for the external projection. Distinguish
  // different repositories even when their basenames coincide.
  const canonical = new Map<string, Set<string>>();
  for (const repo of repositories) {
    let identity = repo;
    try {
      if (root) identity = canonicalRepoPath(root, repo);
    } catch {
      // Preserve the configured name when the repository cannot be resolved.
    }
    const aliases = canonical.get(identity) ?? new Set<string>();
    for (const name of [identity, repo, basename(identity), basename(repo)]) {
      if (name && name !== ".") aliases.add(name);
    }
    canonical.set(identity, aliases);
  }
  const reportLabels = new Map<string, string>();
  for (const [index, aliases] of [...canonical.values()].entries()) {
    const label =
      options.doctorProjection || canonical.size > 1 ? `[repository ${index + 1}]` : "[repository]";
    for (const name of aliases) {
      reportLabels.set(name, reportLabels.has(name) ? "[repository]" : label);
    }
  }
  const reportIdentifiers = [...reportLabels.keys()].sort((a, b) => b.length - a.length);
  // Chinese prose, task identifiers and literal JSON control escapes commonly
  // adjoin names. Preserve ordinary ASCII words containing a short repository name.
  const reportNames = reportIdentifiers.length
    ? new RegExp(
        `\\u0001\\d+\\u0002|\\[redacted path\\]|<workbench>|(?:(?<![A-Za-z0-9])|(?<=\\\\(?:[bfnrt]|u000[89ab-f])))(?:${reportIdentifiers.map(escapePattern).join("|")})(?![A-Za-z0-9])`,
        "gu",
      )
    : undefined;

  /** Mask names at terminal-control boundaries before joining the plain text for secret and path cleanup. */
  function reportControlSeparators(value: string): string {
    if (!reportNames) return stripVTControlCharacters(value);
    const spans = value.split(reportTerminalControls);
    if (spans.length === 1) return stripVTControlCharacters(value);
    const plain = spans
      .map((span, index) =>
        span.replace(reportNames, (match, offset) =>
          (index > 0 && offset === 0) || (index < spans.length - 1 && offset + match.length === span.length)
            ? (reportLabels.get(match) ?? match)
            : match,
        ),
      )
      .join("");
    return stripVTControlCharacters(plain);
  }

  const logPattern = root
    ? new RegExp(
        escapePattern(root) + '/(\\.workbench/(?:runs|logs)/[^\\r\\n"\x27<>]*?verify-[a-f0-9-]{36}\\.log)',
        "g",
      )
    : undefined;

  const reportRootAliases = new Set<string>();
  if (root) {
    reportRootAliases.add(root);
    try {
      reportRootAliases.add(realpathSync(root));
    } catch {
      // The report may outlive the workbench checkout.
    }
  }
  const rootPrefix = [...reportRootAliases].map((path) => escapePattern(path) + "/").join("|");
  const reportLogPattern = new RegExp(
    `(?:${rootPrefix ? rootPrefix + "|" : ""}(?<![A-Za-z0-9_/]))(\\.workbench/(?:runs/[^/\\r\\n"'<>]+/verify|logs/verify)/verify-[a-f0-9-]{36}\\.log)`,
    "g",
  );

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
    if (!localDiagnostic)
      return reportNames ? value.replace(reportNames, (match) => reportLabels.get(match) ?? match) : value;
    return names
      ? value.replace(names, (match, offset: number, full: string) =>
          localDiagnostic && /(?:action|stage) ["']?$/i.test(full.slice(0, offset))
            ? match
            : repositoryLabels.get(match)!,
        )
      : value;
  }

  /** Keep the verification log UUID and fixed path components available for correlation. */
  function reportLogPath(path: string) {
    return path.replace(
      /^(\.workbench\/runs\/)([^/]+)(\/verify\/verify-[a-f0-9-]{36}\.log)$/,
      (_match, prefix, task, suffix) => prefix + redactRepositoryNames(redactSecrets(task), false) + suffix,
    );
  }

  function clean(value: string, relativeInputs: readonly string[] = [], localDiagnostic = false) {
    let text = redactSecrets(localDiagnostic ? value : reportControlSeparators(value));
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
    const references = localDiagnostic ? logPattern : reportLogPattern;
    if (references)
      text = text.replace(references, (_match, path: string) =>
        protect(localDiagnostic ? path : reportLogPath(path)),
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

  function redactReportKey(name: string) {
    const value = redactSecrets(stripVTControlCharacters(name));
    if (reportFields.has(value)) return value;
    return redactRepositoryNames(redactSecrets(reportControlSeparators(name)), false);
  }

  /** Decode JSON strings in log records before masking their contents, including nested records. */
  function cleanReportText(value: string): string {
    const text = redactSecrets(reportControlSeparators(value));
    const strings = /"(?:[^"\\\x00-\x1f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/g;
    const cleanSpan = (span: string) => clean(span.replace(/\\+(?:u001b|x1b|033)(?=[\[\]])/gi, "\x1b"));
    let start = 0;
    let result = "";
    for (const match of text.matchAll(strings)) {
      const token = match[0];
      const decoded = JSON.parse(token) as string;
      result += cleanSpan(text.slice(start, match.index));
      result += decoded === token.slice(1, -1) ? clean(token) : JSON.stringify(cleanReportText(decoded));
      start = match.index + token.length;
    }
    return result + cleanSpan(text.slice(start));
  }

  function project(value: unknown, key?: string): unknown {
    if (key && sensitiveKey(key)) return "***";
    if (typeof value === "string") {
      if (key === "checkout") return "[redacted path]";
      if (key === "log_path") {
        const plain = stripVTControlCharacters(value);
        const match = plain.matchAll(reportLogPattern).next().value;
        if (match?.[0] === plain) return reportLogPath(redactSecrets(match[1]));
      }
      if (key === undefined && /^(?:file:\/\/\/|\/(?!\/)|~\/|[A-Z]:[\\/]|\\\\)/i.test(value))
        return "[redacted path]";
      return cleanReportText(value);
    }
    if (Array.isArray(value)) {
      const items =
        (key === "command" || key === "argv") && value.every((item) => typeof item === "string")
          ? redactArguments(value)
          : value;
      return items.map((item) => project(item));
    }
    if (value && typeof value === "object") {
      const entries = new Map<string, unknown>();
      const explanation = safeNonInheritedDiagnostic(value, reportIdentifiers);
      for (const [name, item] of Object.entries(value)) {
        if (name === "non_inherited_reason" || name === "non_inherited_detail") continue;
        const label = redactReportKey(name);
        let unique = label;
        for (let index = 2; entries.has(unique); index++) unique = `${label} (${index})`;
        entries.set(unique, project(item, name));
      }
      return { ...Object.fromEntries(entries), ...explanation };
    }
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
