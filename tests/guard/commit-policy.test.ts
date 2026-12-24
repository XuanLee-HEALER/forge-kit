import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  commitPolicyFixture,
  dynamicGitFuse,
  goodCommit,
  goodSubject,
  guidance,
  quote,
  rules,
  sharedWorktreeFuse,
  subjectPattern,
} from "../helpers/commit-policy-fixture";

const f = commitPolicyFixture();
const { s, app, tools, linked, unrelated, noGit, unregistered, allow, deny, hook, configurePolicy } = f;
const badCommit = "git commit -m bad";
const patternRule = /subject_pattern/;
const lengthRule = /max_subject_length/;
const missingSource =
  /(?:缺少|未提供|找不到)[^\n]*(?:-m|消息来源)|(?:missing|no)[^\n]*(?:message source|message argument)/i;
const emptySubject =
  /(?:没有|无|缺少|未找到)[^\n]*(?:有效主题|非空.*主题)|no[^\n]*(?:valid|effective|nonblank)[^\n]*subject/i;
const expansion = /展开|变量|命令替换|expansion|substitution/i;
const missingFile = /不存在|找不到|not found|no such file/i;
const boundary = /越界|范围之外|outside|out of bounds/i;
const message = (value: string) => "-m " + quote(value);
const file = (path: string) => "-F " + quote(path);
const commit = (args = "") => ("git commit " + args).trimEnd();
const withPath = (cwd: string, args: string) => "git -C " + quote(cwd) + " commit " + args;

beforeAll(() => f.init(), 60_000);
afterAll(s.cleanup);

function staticDenial(command: string, detail: RegExp, options?: Parameters<typeof deny>[2]) {
  const reason = deny(command, detail, options);
  expect(reason, command).toContain(guidance);
  expect(reason, command).toMatch(/字面[^\n]*-m|literal[^\n]*-m|(?:-m)[^\n]*(?:literal|字面)/i);
  expect(reason, command).toMatch(/(?:先|单独|first|separate)[^\n]*-F <file>/i);
  return reason;
}

function subjectDenial(command: string, subject: string, options?: Parameters<typeof deny>[2]) {
  const reason = deny(command, patternRule, options);
  expect(reason, command).toContain(subject);
  expect(reason, command).toContain(subjectPattern);
  expect(reason, command).toContain(guidance);
  return reason;
}

function observe(targets: string[], fault?: "swap" | "open" | "read") {
  const log = join(s.root, "commit-message-io");
  rmSync(log, { force: true });
  return {
    probe: { targets, log, fault },
    events: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

test("C3 Guard reports a malformed field and the corrected configuration can be retried", () => {
  f.configurePolicy({ ...rules, max_subject_length: 0 });
  f.deny(goodCommit, /extensions\.commit_policy\.max_subject_length/);
  f.configurePolicy();
  f.allow(goodCommit);
});

test("G1 uses effective directory, Git target and registration before inspecting message paths", () => {
  configurePolicy();
  subjectDenial(badCommit, "bad");
  subjectDenial(badCommit, "bad", { cwd: tools, workdir: app });
  allow(badCommit, { cwd: app, workdir: tools });
  subjectDenial(withPath(linked, "-m bad"), "bad", { cwd: unrelated });
  subjectDenial("git --git-dir=" + quote(join(app, ".git")) + " commit -m bad", "bad", { cwd: unrelated });
  allow(withPath(tools, "-m bad"));

  const path = join(app, "scope-missing-message.txt");
  const io = observe([path]);
  const command = commit(file(path));
  staticDenial(command, missingFile, { probe: io.probe });
  expect(io.events()).toContain("metadata");

  const skipped = observe([path]);
  allow(command, { cwd: tools, probe: skipped.probe });
  expect(skipped.events()).toEqual([]);
  expect(s.run(["git", "-C", noGit, "rev-parse", "--show-toplevel"]).code).toBe(128);
  for (const cwd of [tools, unregistered, unrelated, noGit]) allow(command, { cwd });

  const { repos: _scope, ...all } = rules;
  for (const policy of [all, { ...all, repos: [] }]) {
    configurePolicy(policy);
    subjectDenial(badCommit, "bad", { cwd: tools });
  }
}, 30_000);

test("G1 checks a registered repository before its first commit", () => {
  const unborn = join(s.work, "unborn");
  f.addRepo(unborn, { initialCommit: false });
  f.configure({ commit_policy: { ...rules, repos: ["unborn"] } }, ["app", "tools", "unborn"]);

  const head = () => s.run(["git", "-C", unborn, "rev-parse", "--verify", "HEAD"]);
  expect(head().code).not.toBe(0);
  subjectDenial(badCommit, "bad", { cwd: unborn });
  expect(head().code).not.toBe(0);
  allow(goodCommit, { cwd: unborn });
  s.git(unborn, "commit", "-m", goodSubject, "--", "fixture.txt");
  expect(head().code).toBe(0);
  expect(s.git(unborn, "log", "-1", "--format=%s").trimEnd()).toBe(goodSubject);
});

test("G2 applies the same rules to every role and with Git hooks disabled", () => {
  configurePolicy();
  const denial = subjectDenial(badCommit, "bad");
  allow(goodCommit);
  for (const agent of ["implementer", "executor", "other"]) {
    allow(goodCommit, { agent });
    expect(subjectDenial(badCommit, "bad", { agent })).toBe(denial);
  }
  for (const args of ["-nm bad", "-n -m bad", "--no-verify -m bad"]) {
    subjectDenial(commit(args), "bad");
  }
});

test("G3 respects semantic exemptions without skipping value tokens or the shared worktree fuse", () => {
  configurePolicy();
  for (const args of [
    "--help",
    "-h",
    "--dry-run",
    "--short",
    "--porcelain",
    "--status --dry-run",
    "--no-edit",
  ])
    allow(commit(args));

  for (const command of ["git --help commit", "git -h commit", "git commit --help-all"]) allow(command);

  writeFileSync(join(app, "--dry-run"), "bad\n");
  for (const [args, subject] of [
    ["--status -m bad", "bad"],
    ["-m '--dry-run'", "--dry-run"],
    ["-m --help-all", "--help-all"],
    ["-F --dry-run", "bad"],
    ["-m bad -- --dry-run", "bad"],
    ["-m bad -- --help-all", "bad"],
    ["--no-edit -m bad", "bad"],
    ["-m bad --no-edit", "bad"],
  ])
    subjectDenial(commit(args), subject);

  for (const prefix of ["Merge ", "Revert ", "fixup!", "squash!"]) {
    allow(commit(message(" \t\n# comment\n" + prefix + "非英语".repeat(20))));
  }
  subjectDenial(commit(message("bad\n\nMerge unrelated history")), "bad");
  expect(hook(commit("--amend --no-edit"))).toBe(sharedWorktreeFuse);
}, 30_000);

test("G4 uses the first valid literal subject and checks the pattern and code point limit independently", () => {
  configurePolicy();
  const literal = quote(goodSubject);
  for (const args of ["-m " + literal, "--message=" + literal, "--message " + literal, "-am " + literal]) {
    allow(commit(args));
  }
  for (const [args, subject] of [
    ["-am bad", "bad"],
    [message("添加搜索"), "添加搜索"],
    [message("feat: 添加搜索"), "feat: 添加搜索"],
  ])
    subjectDenial(commit(args), subject);

  const tooLong = "feat: " + "A".repeat(27);
  const lengthFailure = deny(commit(message(tooLong)), lengthRule);
  expect(lengthFailure).toContain(tooLong);
  expect(lengthFailure).not.toMatch(patternRule);
  const patternFailure = subjectDenial(badCommit, "bad");
  expect(patternFailure).not.toMatch(lengthRule);

  const body = "\n\n正文 --dry-run -F .\n" + "z".repeat(500);
  allow(commit(message(goodSubject + body)));
  allow(commit(message(" \t\n# empty paragraph") + " " + message(goodSubject + body) + " -m bad"));
  subjectDenial(commit(message("# intro\nbad\n" + goodSubject) + " " + message(goodSubject)), "bad");

  configurePolicy({ subject_pattern: "Add" });
  allow(goodCommit);
  configurePolicy({ max_subject_length: 2 });
  allow(commit(message("A🚀")));
  const unicode = "e\u0301🚀";
  const unicodeFailure = deny(commit(message(unicode)), lengthRule);
  expect(unicodeFailure).toContain(unicode);
  expect(unicodeFailure).toMatch(/(?:^|\D)3(?:\D|$)/);
  expect(unicodeFailure).toMatch(/(?:^|\D)2(?:\D|$)/);
}, 30_000);

test("G5 reports missing or dynamic subjects, retains the Git fuse and supplies complete feedback", () => {
  const marker = join(s.root, "unexpected-command-substitution");
  const variable = 'git commit -m "feat: $MSG"';
  const substitution = 'git commit -m "feat: $(printf marker > ' + quote(marker) + '; printf Search)"';
  const laterDynamic = goodCommit + ' -m "$MSG"';
  const env = { MSG: "Add search" };

  f.configure();
  for (const command of [variable, substitution, laterDynamic]) {
    expect(hook(command, { env })).toBe(dynamicGitFuse);
  }

  configurePolicy();
  const absent = staticDenial(commit(), missingSource);
  const blank = staticDenial(commit(message(" \t\n\n")), emptySubject);
  const comments = staticDenial(commit(message("# first comment\n# second comment")), emptySubject);
  expect(absent).not.toBe(blank);
  expect(absent).not.toBe(comments);
  for (const command of [variable, substitution, laterDynamic]) {
    const reason = staticDenial(command, expansion, { env });
    expect(reason).toMatch(/提交消息含 Shell 展开|commit message contains shell expansion/i);
    expect(reason).toContain(dynamicGitFuse);
  }
  expect(existsSync(marker)).toBe(false);

  allow(commit(message("feat: Keep $MSG $(echo Search)")), { env });
  const subject = "标题" + "非".repeat(38);
  const first = subjectDenial(commit(message(subject + "\n\nInitial body")), subject);
  expect(first).toMatch(lengthRule);
  expect(first).toMatch(/(?:^|\D)40(?:\D|$)/);
  expect(first).toMatch(/(?:^|\D)32(?:\D|$)/);
  expect(first).not.toContain("Initial body");
  const differentBody = subjectDenial(commit(message(subject + "\n\nReplacement body")), subject);
  expect(differentBody).toBe(first);
}, 30_000);

test("G6 rejects a compound call and preserves the staged change for a corrected commit", () => {
  configurePolicy();
  subjectDenial(goodCommit + " && " + badCommit, "bad");

  const fixture = join(app, "fixture.txt");
  const change = "Staged change for search\n";
  writeFileSync(fixture, change);
  s.git(app, "add", "--", "fixture.txt");
  const head = s.git(app, "rev-parse", "HEAD");
  const staged = s.git(app, "diff", "--cached", "--", "fixture.txt");
  expect(staged).toContain(change.trim());
  subjectDenial(badCommit + " -- fixture.txt", "bad");
  expect(s.git(app, "rev-parse", "HEAD")).toBe(head);
  expect(s.git(app, "diff", "--cached", "--", "fixture.txt")).toBe(staged);
  expect(s.git(app, "show", ":fixture.txt")).toBe(change);

  allow(goodCommit + " -- fixture.txt");
  s.git(app, "commit", "-m", goodSubject, "--", "fixture.txt");
  expect(s.git(app, "rev-parse", "HEAD")).not.toBe(head);
  expect(s.git(app, "log", "-1", "--format=%s").trimEnd()).toBe(goodSubject);
  expect(s.git(app, "show", "HEAD:fixture.txt")).toBe(change);

  staticDenial('git commit -m "feat: $MSG"', expansion, { env: { MSG: "Add search" } });
  allow(goodCommit);
});

test("F1 reads a bounded file from either allowed directory using Git's effective cwd", () => {
  configurePolicy();
  const body = " \t\n# comment\n" + goodSubject + "\n\n非英语正文 --dry-run\n" + "x".repeat(500);
  const shared = s.privateFile("workbench-message.txt", body);
  const relative = "local-message.txt";
  writeFileSync(join(linked, relative), body);
  writeFileSync(join(unrelated, relative), "bad\n");

  allow(withPath(linked, file(relative)), { cwd: unrelated });
  allow(withPath(linked, "--file=" + quote(shared)), { cwd: unrelated });
  allow(withPath(linked, "--file " + quote(join(linked, relative))), { cwd: unrelated });

  writeFileSync(join(linked, relative), body.replace(goodSubject, "bad"));
  subjectDenial(withPath(linked, file(relative)), "bad", { cwd: unrelated });

  const prefix = goodSubject + "\n\n";
  const atLimit = prefix + "x".repeat(256 * 1024 - Buffer.byteLength(prefix));
  const bounded = s.privateFile("bounded-message.txt", atLimit);
  allow(commit(file(bounded)));
  writeFileSync(bounded, atLimit + "x");
  staticDenial(commit(file(bounded)), /256\s*KiB/i);
});

test("F2 rejects unsafe files without reading external or replacement content", () => {
  configurePolicy();
  const sentinel = "Private message fixture marker f8c7";
  const compliant = goodSubject + "\n\n" + sentinel + "\n";
  const outside = join(s.root, "outside-message.txt");
  writeFileSync(outside, compliant);
  const link = join(app, "linked-outside-message.txt");
  symlinkSync(outside, link);

  for (const path of [outside, link]) {
    const io = observe([outside, path]);
    const reason = staticDenial(commit(file(path)), boundary, { probe: io.probe });
    expect(io.events()).not.toContain("open");
    expect(io.events()).not.toContain("read");
    expect(reason).not.toContain(sentinel);
  }

  staticDenial(commit(file(app)), /普通文件|regular file/i);
  staticDenial(commit(file(join(app, "missing-message.txt"))), missingFile);
  staticDenial(commit("-F -"), /stdin|标准输入/i);
  const watched = s.privateFile("app/watched-message.txt", compliant);
  const dynamicPath = commit('-F "$FILE"');
  const env = { FILE: watched };
  f.configure();
  expect(hook(dynamicPath, { env })).toBe(dynamicGitFuse);
  configurePolicy();
  const dynamic = staticDenial(dynamicPath, expansion, { env });
  expect(dynamic).toMatch(/提交消息文件路径含 Shell 展开|commit message file path contains shell expansion/i);
  expect(dynamic).toContain(dynamicGitFuse);
  const literal = s.privateFile("app/$FILE", compliant);
  allow(commit(file(literal)));

  const positive = observe([watched]);
  allow(commit(file(watched)), { probe: positive.probe });
  expect(positive.events()).toContain("open");
  expect(positive.events()).toContain("read");

  for (const [fault, detail] of [
    ["open", /不可读取|无法读取|unreadable|cannot read/i],
    ["read", /不可读取|无法读取|unreadable|cannot read/i],
    ["swap", /身份[^\n]*变化|identity[^\n]*(?:changed|mismatch)/i],
  ] as const) {
    writeFileSync(watched, goodSubject + "\n");
    writeFileSync(watched + ".replacement", compliant);
    const io = observe([watched], fault);
    const reason = staticDenial(commit(file(watched)), detail, { probe: io.probe });
    expect(io.events()).toContain("metadata");
    expect(io.events()).toContain("open");
    expect(io.events().includes("read")).toBe(fault === "read");
    if (fault === "swap") {
      expect(io.events()).toContain("swap");
      expect(readFileSync(watched, "utf8")).toBe(compliant);
    }
    expect(reason).not.toContain(sentinel);
  }
}, 30_000);
