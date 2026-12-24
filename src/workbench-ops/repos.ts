import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type Document, isMap, isNode, isScalar, isSeq } from "yaml";
import { githubWorkflows } from "../apply/signals";
import { inspectApplyPath } from "../apply/catalog";
import { readApplyManifest } from "../apply/facts";
import { findWorkbenchRoot, repoCardPath } from "../workbench/config";
import { localPath } from "../workbench/instance";
import { checkMigration } from "../assets/managed-assets";
import { atomicWriteFile, relativePathWithin } from "../shared/fs-safe";
import { decodeYamlDocument, parseYamlDocument, parseYamlText } from "../shared/yaml";
import { withConfigWriteLock } from "../workbench/config-lock";

function detectRepoCommands(repoDir: string): {
  stack: string[];
  commands: string[];
  workflowCount: number | undefined;
} {
  const exists = (path: string) => {
    try {
      return inspectApplyPath(repoDir, path).stat?.isFile() ?? false;
    } catch {
      return false;
    }
  };
  const stack: string[] = [];
  const commands: string[] = [];

  if (exists("go.mod")) {
    stack.push("Go");
    commands.push("`go test ./...`");
  }
  if (exists("pyproject.toml")) {
    stack.push("Python");
    commands.push("`pytest tests/ -q`");
  }
  if (exists("package.json")) {
    stack.push("JavaScript/TypeScript (Bun)");
    try {
      const pkg = JSON.parse(readApplyManifest({ dir: repoDir, boundaries: [] }, "package.json")) as {
        scripts?: Record<string, string>;
      };
      const runner = "bun run";
      for (const key of ["check", "lint", "typecheck", "test", "build"]) {
        if (pkg.scripts?.[key]) commands.push(`\`${runner} ${key}\``);
      }
    } catch {
      // Ignore invalid package.json
    }
  }
  if (exists("justfile")) {
    stack.push("just");
    commands.push("`just --list`");
  }
  const makefile = ["GNUmakefile", "makefile", "Makefile"].find(exists);
  if (makefile) {
    try {
      const mk = readApplyManifest({ dir: repoDir, boundaries: [] }, makefile);
      const targets = ["build", "test", "lint", "generate", "api", "dal"].filter((target) =>
        new RegExp(`^${target}:`, "m").test(mk),
      );
      commands.push(...targets.map((target) => "\`make " + target + "\`"));
    } catch {
      /* An unreadable makefile supplies no verified commands. */
    }
  }
  const warnings: string[] = [];
  const workflows = githubWorkflows({ dir: repoDir, boundaries: [] }, warnings);
  const workflowCount = warnings.length ? undefined : workflows.length;
  return { stack, commands: [...new Set(commands)], workflowCount };
}

/** Read the configured list with the registration command's existing string normalization. */
function configuredRepos(value: unknown): string[] {
  const repos = (value as { repos?: unknown } | null)?.repos;
  return Array.isArray(repos) ? repos.map(String) : [];
}

/** Check the full repository list before accepting a registration. */
function verifyRepoList(value: unknown, expected: string[], repoName: string, yamlPath: string): void {
  const actual = configuredRepos(value);
  if (actual.length !== expected.length || actual.some((repo, i) => repo !== expected[i])) {
    throw new Error(`Failed to persist repo "${repoName}" into ${yamlPath}`);
  }
}

/** Append a line at a block boundary using the source's indentation and line endings. */
function appendYamlBlockLine(raw: string, start: number, end: number, line: string): string {
  const indent = start - (raw.lastIndexOf("\n", start - 1) + 1);
  const newline = raw.includes("\r\n") ? "\r\n" : "\n";
  const before = raw.slice(0, end);
  const separator = before.endsWith("\n") ? "" : newline;
  return before + separator + " ".repeat(indent) + line + newline + raw.slice(end);
}

/** Edit the existing repos node in place so unrelated settings keep their original bytes. */
function appendRepoYaml(raw: string, document: Document.Parsed, updated: string[], repoName: string): string {
  const repos = document.get("repos", true);
  if (!isNode(repos) || !repos.range) {
    const root = document.contents;
    if (isMap(root) && !root.flow && root.range) {
      return appendYamlBlockLine(raw, root.range[0], root.range[1], "repos: " + JSON.stringify(updated));
    }
    // An explicit empty document has a synthetic null scalar and may carry comments.
    if (
      document.directives?.docStart &&
      document.range &&
      isScalar(root) &&
      root.value === null &&
      root.source === "" &&
      !root.anchor &&
      !root.tag
    ) {
      const [start, end] = document.range;
      return appendYamlBlockLine(raw, start, end, "repos: " + JSON.stringify(updated));
    }
    document.set("repos", updated);
    return document.toString();
  }

  const [start, end] = repos.range;
  const name = JSON.stringify(repoName);
  if (!isSeq(repos)) {
    const leading = /\s/.test(raw[start - 1] ?? "") ? "" : " ";
    const trailing = raw[end] === "#" ? " " : "";
    return raw.slice(0, start) + leading + JSON.stringify(updated) + trailing + raw.slice(end);
  }
  if (repos.flow) {
    const last = repos.items.at(-1);
    const offset = end - 1;
    const comma =
      isNode(last) && last.range && !raw.slice(last.range[2], offset).trimStart().startsWith(",") ? ", " : "";
    return raw.slice(0, offset) + comma + name + raw.slice(offset);
  }

  return appendYamlBlockLine(raw, start, end, "- " + name);
}

/**
 * Append a repository under the config write lock, validating the candidate before publishing.
 * Return false if already listed, and propagate parse, publish or readback errors.
 */
function updateReposInWorkbenchYaml(yamlPath: string, repoName: string): boolean {
  return withConfigWriteLock(yamlPath, () => {
    const raw = readFileSync(yamlPath, "utf8");
    const document = parseYamlDocument(raw);
    const original = decodeYamlDocument(document) as Record<string, unknown> | null;
    const existing = configuredRepos(original);
    if (existing.includes(repoName)) return false;

    const updatedRepos = [...existing, repoName];
    const next = appendRepoYaml(raw, document, updatedRepos, repoName);
    const candidate = parseYamlText(next) as Record<string, unknown>;
    verifyRepoList(candidate, updatedRepos, repoName, yamlPath);
    // A repos sequence anchor can also feed settings elsewhere in the document.
    if (!isDeepStrictEqual({ ...original, repos: undefined }, { ...candidate, repos: undefined })) {
      throw new Error(`Failed to persist repo "${repoName}" into ${yamlPath}`);
    }
    atomicWriteFile(yamlPath, next, { mode: 0o666, temporaryPath: `${yamlPath}.${process.pid}.tmp` });
    verifyRepoList(parseYamlText(readFileSync(yamlPath, "utf8")), updatedRepos, repoName, yamlPath);
    return true;
  });
}

/**
 * Register a primary checkout at the workbench root or one level below it. Return the
 * repository name, card path and whether the configuration gained a new entry.
 * Create the card if missing, replace it only with force, and throw on invalid paths or writes.
 */
export function addRepo(opts: { repoPath: string; workbenchDir?: string; force?: boolean }): {
  repoName: string;
  cardPath: string;
  registered: boolean;
} {
  const absRepo = realpathSync(opts.repoPath);
  const gitEntry = join(absRepo, ".git");
  if (!existsSync(gitEntry)) {
    throw new Error(`Not a git repository: ${absRepo}`);
  }
  if (!statSync(gitEntry).isDirectory()) {
    throw new Error(
      `${absRepo} is a linked git worktree (.git is a file, not a directory). Register the primary repository instead.`,
    );
  }
  const root = findWorkbenchRoot(opts.workbenchDir ?? absRepo, true);
  checkMigration(root);
  const yamlPath = localPath(root, ".workbench/workbench.yaml");
  for (const file of [yamlPath, localPath(root, ".workbench/kit-lock.json")])
    if (!statSync(file, { throwIfNoEntry: false })?.isFile())
      throw new Error("Not an initialized workbench: missing " + file + "; use forge init");
  const rel = relativePathWithin(root, absRepo);
  if (rel === null || rel.startsWith("..") || rel.includes("/")) {
    throw new Error(
      `Repository ${absRepo} must be the workbench root or a direct subdirectory inside workbench root ${root} so guard/ledger/wb-git can track it consistently.`,
    );
  }

  const repoName = rel || ".";
  const cardPath = repoCardPath(root, repoName);

  if (!existsSync(cardPath) || opts.force) {
    const info = detectRepoCommands(absRepo);
    const md = [
      `# ${repoName}`,
      "",
      "## 技术栈与本地命令",
      "",
      `- **技术栈**：${info.stack.join(" / ") || "待核实"}`,
      "- **仓库路径**：`" + repoName + "`",
      ...(info.commands.length ? info.commands.map((c) => `- ${c}`) : ["- 待补充构建、测试与生成命令"]),
      "",
      "## 代码风格与偏好",
      "",
      "- 结合近期样板路径记录分层命名、数据访问、错误处理与最小测试闭环。",
      "",
      "## CI 与分支约束",
      "",
      info.workflowCount === undefined
        ? "- GitHub Actions 清单待核实。"
        : `- GitHub Actions 有效 workflow 共 ${info.workflowCount} 个。运行 \`forge apply --json\` 查看路径。`,
      "- 待核实长期分支、发布标签及必需检查。",
      "",
      "## 禁区与历史旧范式",
      "",
      "- 记录经确认的敏感路径、勿照抄的旧写法及其替代样板。",
      "",
      "## Domain Index",
      "",
    ].join("\n");
    mkdirSync(dirname(cardPath), { recursive: true });
    writeFileSync(cardPath, md, "utf8");
  }

  const registered = updateReposInWorkbenchYaml(yamlPath, repoName);

  return { repoName, cardPath, registered };
}
