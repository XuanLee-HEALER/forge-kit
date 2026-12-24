import { lstatSync, readSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { locateRepo } from "../workbench/locate-repo";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import {
  extractGhPrSubcommand,
  type GhPrParseIssue,
  parseGhPrArgs,
  parseGhRepoSpec,
} from "../command-analysis/gh-remote";
import { qualifyGhRepoSpec } from "../workbench/gh-host";
import { repoOrigin } from "../git/remote";
import { resolveGitDirFlags } from "../git/git-cmd";
import type { ShellInvocation } from "../command-analysis/shell-ast";
import { readInstanceConfig } from "../workbench/instance-config";
import { resolvePrTemplate } from "../workbench/instance-pr-template";
import { writeTargets } from "./write-targets";

const bodyFileLimit = 256 * 1024;

/** Project actionable PR calls, retaining the effective flag value's shell word after argv reordering. */
function prCandidate(call: ShellInvocation, index: number) {
  const { words, prefix } = call;
  if (prefix.bin !== "gh") return;
  const indices: number[] = [];
  const gh = extractGhPrSubcommand(
    words.map((word) => word.value),
    prefix,
    indices,
  );
  if (!gh || (gh.subcmd !== "create" && gh.subcmd !== "new" && gh.subcmd !== "edit")) return;
  const edit = gh.subcmd === "edit";
  const positions: NonNullable<Parameters<typeof parseGhPrArgs>[2]> = {};
  const issues: GhPrParseIssue[] = [];
  const args = parseGhPrArgs(gh.subArgs, edit, positions, issues);
  const expanded = (key: keyof typeof positions) => {
    const position = positions[key];
    return position !== undefined && !!words[indices[position]]?.hasExpansion;
  };
  if ((args.help && !expanded("help")) || (!edit && args.dryRun && !expanded("dryRun"))) return;
  return {
    call,
    index,
    subcmd: gh.subcmd,
    edit,
    args,
    expanded,
    hasRepoFlag: positions.repo !== undefined,
    issues,
  };
}

type Candidate = NonNullable<ReturnType<typeof prCandidate>>;
type Template = NonNullable<ReturnType<typeof resolvePrTemplate>>["item"]["value"];

/** Resolve candidate repositories using only local Git data and this hook's strict configuration snapshot. */
function repositoryResolver(root: string, registered: ReadonlySet<string>) {
  const directories = new Map<string, string | null>();
  const locations = new Map<string, ReturnType<typeof locateRepo>>();
  const origins = new Map<string, ReturnType<typeof repoOrigin>>();
  return ({ call, args, expanded, hasRepoFlag }: Candidate) => {
    const { prefix, cwds, words } = call;
    const prefixWords = words.slice(0, words.length - prefix.args.length - 1);
    if (
      cwds.length !== 1 ||
      prefix.dirs.some((dir) => prefixWords.some((w) => w.hasExpansion && w.value.endsWith(dir)))
    )
      return;
    const cwdKey = JSON.stringify([cwds[0], prefix.dirs]);
    if (!directories.has(cwdKey)) directories.set(cwdKey, resolveGitDirFlags(cwds[0], prefix.dirs, true));
    const cwd = directories.get(cwdKey);
    if (!cwd) return;
    const effective = (key: string) => {
      const value = prefix.effective(key);
      const assignment = prefixWords.findLast((word) => word.value.startsWith(key + "="));
      // An unexpanded assignment cannot establish a real repository or host.
      return assignment?.hasExpansion && assignment.value === key + "=" + value ? "?" : value;
    };
    const spec = hasRepoFlag ? args.repo : effective("GH_REPO") || null;
    let repo: string | undefined;
    if (hasRepoFlag || spec !== null) {
      if (!spec || expanded("repo")) return;
      const identity = parseGhRepoSpec(qualifyGhRepoSpec(spec, effective, cwd));
      if (!identity) return;
      for (const name of registered) {
        if (!origins.has(name)) origins.set(name, repoOrigin(resolve(root, name)));
        const origin = origins.get(name);
        if (
          origin?.host !== identity.host ||
          origin.owner !== identity.owner ||
          origin.repo !== identity.repo
        )
          continue;
        if (repo !== undefined) return;
        repo = name;
      }
      if (repo === undefined) return;
    }
    if (!locations.has(cwd)) locations.set(cwd, locateRepo(root, cwd, registered));
    const location = locations.get(cwd);
    repo ??= location?.repo;
    if (repo === undefined || !registered.has(repo)) return;
    const checkout = location?.repo === repo ? location.checkoutDir : resolve(root, repo);
    return { cwd, repo, checkout };
  };
}

type BodyFile = { body: string } | { gap: string };

/** Read a bounded regular file whose checked physical path and opened identity agree. */
function readBodyFile(root: string, checkout: string, cwd: string, value: string): BodyFile {
  const supplied = isAbsolute(value) ? value : cwd + "/" + value;
  const allowedPath = () =>
    realpathWithin(root, supplied, { includeRoot: false }) ??
    realpathWithin(checkout, supplied, { includeRoot: false });
  try {
    if (!value) return { gap: "请用 --body-file <path> 指定已写入的 PR 正文文件" };
    const path = allowedPath();
    if (!path) return { gap: "--body-file 路径越界，请改用工作台或目标仓检出目录内的正文文件" };
    const expected = lstatSync(path, { bigint: true });
    if (!expected.isFile()) return { gap: "--body-file 必须指向可读取的普通文件" };
    const tooLarge = { gap: "--body-file 超过 256 KiB，请缩减正文文件" };
    return withBoundRegularFile(path, expected, (fd, stat) => {
      if (!(stat.mode & 0o444n)) return { gap: "--body-file 不可读取，请检查正文文件的权限" };
      if (stat.size > bodyFileLimit) return tooLarge;
      const changed = { gap: "--body-file 在检查期间发生变化，请单独写入正文文件后重试" };
      if (allowedPath() !== path) return changed;
      const current = lstatSync(path, { bigint: true });
      if (current.dev !== stat.dev || current.ino !== stat.ino) return changed;
      const bytes = Buffer.allocUnsafe(bodyFileLimit + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) return { body: bytes.toString("utf8", 0, offset) };
        offset += count;
      }
      return tooLarge;
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { gap: "--body-file 不存在，请先单独写入 PR 正文文件" };
    return { gap: "--body-file 不可读取，请检查正文文件的路径和权限后重试" };
  }
}

/** Find nonempty heading occurrences, respecting Markdown fences and section boundaries. */
function headingGaps(body: string, required: string[], ordered: boolean): string[] {
  const headings = new Set(required);
  const occurrences: { title: string; level: number; start: number; content: boolean }[] = [];
  const open: typeof occurrences = [];
  let fence: string | undefined;
  let lastContent = -1;
  const finish = () => {
    const section = open.pop()!;
    section.content = lastContent > section.start;
  };
  for (const [index, raw] of body.split("\n").entries()) {
    const line = raw.trim();
    if (fence) {
      if (line.startsWith(fence) && /^(?:`+|~+)$/.test(line)) fence = undefined;
      continue;
    }
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
      fence = marker[1];
      continue;
    }
    const atx = /^(#{1,6})(?:\s|$)/.exec(line);
    const requiredTitle = headings.has(line);
    const level = line === "---" ? 0 : (atx?.[1].length ?? (requiredTitle ? 6 : 7));
    while (open.length && open.at(-1)!.level >= level) finish();
    if (requiredTitle) {
      const section = { title: line, level, start: index, content: false };
      occurrences.push(section);
      open.push(section);
    } else if (line && level === 7) lastContent = index;
  }
  while (open.length) finish();

  const seen = new Set<string>();
  const filled = new Set<string>();
  let next = 0;
  for (const section of occurrences) {
    seen.add(section.title);
    if (!section.content) continue;
    filled.add(section.title);
    if (section.title === required[next]) next++;
  }
  const missing = required.filter((title) => !seen.has(title));
  const empty = required.filter((title) => seen.has(title) && !filled.has(title));
  const gaps = [];
  if (missing.length) gaps.push("缺少必填章节：" + missing.join("、"));
  if (empty.length) gaps.push("必填章节缺少实质内容：" + empty.join("、"));
  if (ordered && filled.size === required.length && next !== required.length)
    gaps.push("必填章节顺序不正确，请按模板排列");
  return gaps;
}

/** Explain how to correct a parse issue using only recognized option names. */
function describeParseIssue(issue: GhPrParseIssue): string {
  switch (issue.kind) {
    case "missing-value":
      return `--${issue.flag} 缺少选项值，请补齐后重试`;
    case "invalid-list":
      return `--${issue.flag} 的列表格式不正确，请检查逗号分隔值及引号后重试`;
    case "invalid-boolean":
      return `--${issue.flag} 的布尔值无效，请使用 true 或 false`;
    case "unknown-option":
      return "gh pr 命令包含不支持的选项，请按命令帮助修正后重试";
    case "extra-operand":
      return "gh pr 命令包含多余的位置参数，请移除后重试";
  }
}

/** Check only the fields governed by this template and report each concrete defect. */
function prGaps(
  candidate: Candidate,
  rule: Template,
  titlePattern: RegExp | undefined,
  loadBody: (path: string) => BodyFile,
  needsSeparateWrite: () => boolean,
): string[] {
  const { args, expanded, edit, subcmd, issues } = candidate;
  const gaps = Array.from(new Set(issues.map(describeParseIssue)));
  if (!edit && rule.disallow_draft && args.draft) gaps.push("当前仓库禁止使用 --draft");
  if (titlePattern && (!edit || args.title !== null)) {
    if (expanded("title")) gaps.push("请用 --title 提供字面标题，标题参数含有 shell 展开");
    else if (args.title === null) gaps.push("请用 --title 显式提供 PR 标题");
    else if (!titlePattern.test(args.title)) gaps.push("PR 标题不符合 title_pattern：" + titlePattern.source);
  }
  const headings = rule.required_headings;
  if (headings && (!edit || args.body !== null || args.bodyFile !== null)) {
    let body = args.body;
    if (expanded("body") || expanded("bodyFile")) {
      gaps.push("正文参数含有 shell 展开，请用 --body 或 --body-file 提供可核验的字面值");
      body = null;
    } else if (args.bodyFile === "-") {
      gaps.push("--body-file - 从 stdin 读取，请用 --body 或已单独写入的 --body-file <path>");
      body = null;
    } else if (args.bodyFile !== null) {
      if (needsSeparateWrite()) {
        gaps.push(`请先单独写入 PR 正文文件，再独立执行 \u0060gh pr ${subcmd} --body-file <path>\u0060`);
        body = null;
      } else {
        const file = loadBody(args.bodyFile);
        if ("gap" in file) {
          gaps.push(file.gap);
          body = null;
        } else body = file.body;
      }
    } else if (body === null) gaps.push("请用 --body 或 --body-file 显式提供可核验的 PR 正文");
    if (body !== null) gaps.push(...headingGaps(body, headings, rule.ordered));
  }
  return gaps;
}

/** Enforce a configured PR template after the existing Guard policies have accepted the call. */
export function checkPrTemplate(root: string, commands: ShellInvocation[]): string | null {
  const candidates = commands.map(prCandidate).filter((candidate) => candidate !== undefined);
  if (!candidates.length) return null;
  const config = resolvePrTemplate(root, readInstanceConfig(root));
  if (!config) return null;
  const rule = config.item.value;
  const scope = rule.repos.length ? new Set(rule.repos) : config.registered;
  const titlePattern = rule.title_pattern === undefined ? undefined : new RegExp(rule.title_pattern);
  const targetFor = repositoryResolver(root, config.registered);
  let checkedPrefix = 0;
  let priorWrite = false;
  for (const candidate of candidates) {
    const target = targetFor(candidate);
    if (!target || !scope.has(target.repo)) continue;
    const gaps = prGaps(
      candidate,
      rule,
      titlePattern,
      (path) => readBodyFile(root, target.checkout, target.cwd, path),
      () => {
        if (!priorWrite) {
          const prior = commands.slice(checkedPrefix, candidate.index);
          priorWrite = prior.some(({ redirs }) => redirs.length > 0) || writeTargets({}, prior).length > 0;
          checkedPrefix = candidate.index;
        }
        return priorWrite;
      },
    );
    if (gaps.length) {
      if (rule.required_headings) gaps.push("PR 正文模板\n" + rule.required_headings.join("\n\n"));
      if (rule.guidance) gaps.push(rule.guidance);
      return "PR 模板门禁拒绝执行\n" + gaps.join("\n");
    }
  }
  return null;
}
