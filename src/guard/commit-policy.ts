import { lstatSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { realpathWithin, withBoundRegularFile } from "../shared/fs-safe";
import type { ShellInvocation } from "../command-analysis/shell-ast";
import { readInstanceConfig } from "../workbench/instance-config";
import { resolveCommitPolicy, type CommitPolicy } from "../workbench/instance-commit-policy";
import { parseCommitOptions, type CommitSource } from "./commit-policy-options";
import { commitCandidate, commitTargetResolver, type CommitTarget } from "./commit-policy-target";

const fileLimit = 256 * 1024;
const fileChanged = "提交消息文件的身份发生变化";
const tooLarge = { reason: "提交消息文件超过 256 KiB" };
const exemptPrefixes = ["Merge ", "Revert ", "fixup!", "squash!"];

type Message = { text: string } | { reason: string };

/** Read at most the limit plus one byte after binding a regular file to its checked physical path. */
function readMessageFile(root: string, { checkout, cwd }: CommitTarget, value: string): Message {
  if (value === "-") return { reason: "提交消息文件 --file - 使用 stdin，无法静态确定内容" };
  if (!value) return { reason: "未指定提交消息文件路径" };
  const supplied = isAbsolute(value) ? value : cwd + "/" + value;
  const allowedPath = () => realpathWithin(root, supplied) ?? realpathWithin(checkout, supplied);
  let checked = false;
  try {
    const path = allowedPath();
    if (!path) return { reason: "提交消息文件路径越界，须位于工作台根或目标 checkout 内" };
    const expected = lstatSync(path, { bigint: true });
    if (!expected.isFile()) return { reason: "提交消息文件必须是普通文件" };
    checked = true;
    return withBoundRegularFile(
      path,
      expected,
      (fd, stat) => {
        if (!(stat.mode & 0o444n)) return { reason: "提交消息文件不可读取，请检查文件权限" };
        if (stat.size > fileLimit) return tooLarge;
        if (allowedPath() !== path) return { reason: fileChanged };
        const current = lstatSync(path, { bigint: true });
        if (current.dev !== stat.dev || current.ino !== stat.ino) return { reason: fileChanged };
        const bytes = Buffer.allocUnsafe(fileLimit + 1);
        let offset = 0;
        while (offset < bytes.length) {
          const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
          if (!count) return { text: bytes.toString("utf8", 0, offset) };
          offset += count;
        }
        return tooLarge;
      },
      fileChanged,
    );
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (checked && (code === "ENOENT" || code === "ELOOP" || (error as Error).message === fileChanged))
      return { reason: fileChanged };
    if (code === "ENOENT" || code === "ENOTDIR") return { reason: "提交消息文件不存在" };
    return { reason: "提交消息文件不可读取，请检查文件路径和权限" };
  }
}

/** Extract the first nonblank line that does not start with Git's default comment marker. */
function firstSubject(text: string): string | undefined {
  for (let start = 0; start < text.length; ) {
    const newline = text.indexOf("\n", start);
    const line = text.slice(start, newline < 0 ? undefined : newline).replace(/\r$/, "");
    if (line.trim() && !line.startsWith("#")) return line;
    if (newline < 0) break;
    start = newline + 1;
  }
}

function sourceDescription({ kind }: CommitSource) {
  return kind === "message" ? "提交消息" : "提交消息文件路径";
}

function sourceExpansion(sources: CommitSource[]): string | undefined {
  const expanded = sources.find(({ word }) => word?.hasExpansion);
  if (expanded) return sourceDescription(expanded) + "含 Shell 展开，无法静态确定";
}

function deny(rule: CommitPolicy, details: string[]) {
  if (rule.guidance !== undefined) details.push(rule.guidance);
  return "提交主题策略（commit_policy）拒绝执行\n" + details.join("\n");
}

function unavailable(rule: CommitPolicy, reason: string) {
  return deny(rule, [reason, "请使用字面量 -m，或先单独写好文件再使用 -F <file>。"]);
}

function loadPolicy(root: string) {
  const config = resolveCommitPolicy(root, readInstanceConfig(root));
  if (!config) return;
  const rule = config.item.value;
  return {
    rule,
    scope: rule.repos.length ? new Set(rule.repos) : config.registered,
    targetFor: commitTargetResolver(root, config.registered),
  };
}

type CommitOptions = ReturnType<typeof parseCommitOptions>;

function exempt(options: CommitOptions) {
  return (
    options.readOnly ||
    (options.noEdit &&
      (!options.allowEmptyMessage || options.reuse) &&
      !options.messages.length &&
      !options.files.length)
  );
}

/** Check a physical fuse denial's own argv without reading any message files or replacing the denial. */
export function commitExpansionFeedback(root: string, call: ShellInvocation): string | null {
  const candidate = commitCandidate(call);
  if (!candidate) return null;
  const options = parseCommitOptions(candidate.commitWords);
  const expansion = sourceExpansion(options.supplied);
  if (!expansion || exempt(options)) return null;
  try {
    const config = loadPolicy(root);
    const target = config?.targetFor(candidate);
    return target && config?.scope.has(target.repo) ? unavailable(config.rule, expansion) : null;
  } catch {
    return null;
  }
}

/** Enforce the first failing in-scope commit after the existing operational checks. */
export function checkCommitPolicy(root: string, commands: ShellInvocation[]): string | null {
  const candidates = commands.map(commitCandidate).filter((candidate) => candidate !== undefined);
  if (!candidates.length) return null;
  const config = loadPolicy(root);
  if (!config) return null;
  const { rule, scope, targetFor } = config;
  const pattern = rule.subject_pattern === undefined ? undefined : new RegExp(rule.subject_pattern);
  for (const candidate of candidates) {
    const options = parseCommitOptions(candidate.commitWords);
    if (exempt(options)) continue;
    const target = targetFor(candidate);
    if (!target || !scope.has(target.repo)) continue;
    const sourceIssue = sourceExpansion(options.supplied);
    if (sourceIssue) return unavailable(rule, sourceIssue);
    if (!options.messages.length && !options.files.length)
      return unavailable(rule, "未提供可静态确定的提交消息来源");

    let subject: string | undefined;
    for (const source of options.messages) {
      if (source.value === undefined) return unavailable(rule, "提交消息选项缺少值");
      subject ??= firstSubject(source.value);
    }
    // Git uses the last file option. Validate every supplied active file before accepting its subject.
    for (const source of options.files) {
      if (source.value === undefined) return unavailable(rule, "提交消息文件选项缺少路径");
      const result = readMessageFile(root, target, source.value);
      if ("reason" in result) return unavailable(rule, result.reason);
      subject = firstSubject(result.text);
    }
    if (subject === undefined) return unavailable(rule, "提交消息没有有效主题");
    if (exemptPrefixes.some((prefix) => subject.startsWith(prefix))) continue;

    const issues: string[] = [];
    if (pattern && !pattern.test(subject)) issues.push("不符合 subject_pattern " + rule.subject_pattern);
    if (rule.max_subject_length !== undefined) {
      let length = 0;
      for (const _ of subject) length++;
      if (length > rule.max_subject_length)
        issues.push(`超过 max_subject_length，实际长度 ${length}，上限 ${rule.max_subject_length}`);
    }
    if (issues.length) return deny(rule, ["主题 " + JSON.stringify(subject), ...issues]);
  }
  return null;
}
