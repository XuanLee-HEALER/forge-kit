import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { GUARD_BUDGET_MS } from "../../src/guard/budget";
import { developerGit } from "../helpers/git-tool";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

const s = sandbox();
const configPath = ".workbench/workbench.yaml";
const app = join(s.work, "app");
const subdir = join(app, "subdir");
const docs = join(s.work, "docs");
const unregistered = join(s.root, "unregistered");
const outside = join(s.root, "outside");
const appRemote = "git.example.invalid/team/app";
const docsRemote = "git.example.invalid/team/docs";
const guidance = "Use the fixture outline.";
const headings = ["## Summary", "## Changes", "## Impact"];
const titlePattern = "^feat: .+";
const title = "feat: describe the change";
const summary = "## Summary\nDescribe the change.\n";
const changes = "## Changes\nList the change.\n";
const impact = "## Impact\nDescribe the impact.\n";
const body = summary + "\n" + changes + "\n" + impact;
const defaultRules = { repos: ["app"], title_pattern: titlePattern, required_headings: headings, guidance };

const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
const titleArg = "-t " + quote(title);
const bodyArg = (content: string) => "-b " + quote(content);
const fileArg = (path: string) => "-F " + quote(path);
const good = titleArg + " " + bodyArg(body);
const create = (args = "") => "gh pr create " + args;
const edit = (args = "") => "gh pr edit 12 " + args;
const missingTitle =
  /(?:explicit|missing|require|verifiab|provide|显式|缺少|提供|核验)[\s\S]*(?:--title|标题)|(?:--title|标题)[^\n]*(?:explicit|missing|require|verifiab|provide|显式|缺少|提供|核验)/i;
const invalidTitle = /title_pattern|(?:title|标题)[^\n]*(?:pattern|match|正则|匹配)/i;
const invalidDraft = /--draft|draft|草稿/i;
const missingBody =
  /(?:explicit|missing|require|verifiab|provide|显式|缺少|提供|核验)[^\n]*(?:--body|正文)|(?:--body|正文)[^\n]*(?:explicit|missing|require|verifiab|provide|显式|缺少|提供|核验)/i;
const staticValue = /expansion|expand|static|variable|substitution|展开|替换|静态|变量/i;
const missingChanges = /(?:missing|缺少|缺失)[^\n]*## Changes|## Changes[^\n]*(?:missing|缺少|缺失)/i;
const order = /order|顺序/i;
const emptyChanges =
  /(?:empty|lacks substantive content|缺少实质内容|空)[^\n]*## Changes|## Changes[^\n]*(?:empty|lacks substantive content|缺少实质内容|空)/i;
const emptyImpact =
  /(?:empty|lacks substantive content|缺少实质内容|空)[^\n]*## Impact|## Impact[^\n]*(?:empty|lacks substantive content|缺少实质内容|空)/i;
const fileFailure = /file|文件/i;
const boundary =
  /outside|boundar|not within|within[^\n]*(?:workbench|checkout)|越界|范围之外|边界|工作台或目标仓检出目录内/i;
const forcePush = "物理保险丝：禁止强制推送或使用强制 refspec 覆盖远端历史。";
let config: Record<string, unknown>;

beforeAll(() => {
  s.ok([releaseCLI(s), "init", s.work]);
  config = parse(s.read(configPath));
  for (const [dir, remote] of [
    [app, appRemote],
    [docs, docsRemote],
    [unregistered, "git.example.invalid/other/app"],
  ]) {
    mkdirSync(dir, { recursive: true });
    s.git(dir, "init", "-b", "main");
    s.git(dir, "remote", "add", "origin", "https://" + remote + ".git");
    writeFileSync(join(dir, "fixture.txt"), "Fixture\n");
    s.git(dir, "add", "--", "fixture.txt");
    s.git(
      dir,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-m",
      "Fixture",
      "--",
      "fixture.txt",
    );
  }
  s.privateFile(".workbench/repos/app.md", "# Application\n");
  s.privateFile(".workbench/repos/docs.md", "# Documentation\n");
  mkdirSync(subdir);
  mkdirSync(outside);
});
afterAll(s.cleanup);

/** Each test writes only the policy for its own cases, using the same registered repositories. */
function configure(prTemplate: Record<string, unknown> | null = defaultRules) {
  const extensions = { ...(config.extensions as Record<string, unknown> | undefined) };
  if (prTemplate) extensions.pr_template = prTemplate;
  s.privateFile(configPath, stringify({ ...config, repos: ["app", "docs"], extensions }));
}

/** Submit the command to the installed Guard as data. The shell command itself never runs. */
function hook(
  command: string,
  workdir = subdir,
  environment: Record<string, string> = {},
): string | undefined {
  const exec = Bun.spawnSync([s.forge, "guard"], {
    cwd: s.work,
    env: { ...s.env, ...environment },
    stdin: Buffer.from(
      JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: s.work,
        session_id: "pr-template-fixture",
        tool_name: "Bash",
        tool_input: { command, workdir },
      }),
    ),
    timeout: GUARD_BUDGET_MS + 5_000,
  });
  const out = exec.stdout.toString();
  const err = exec.stderr.toString();
  expect(exec.exitCode, command + "\n" + out + err).toBe(0);
  expect(err, command).toBe("");
  if (!out) return undefined;
  const decision = JSON.parse(out).hookSpecificOutput;
  expect(decision?.permissionDecision, command).toBe("deny");
  if (typeof decision.permissionDecisionReason !== "string") throw new Error("Missing Guard denial reason");
  return decision.permissionDecisionReason;
}

function allow(command: string, workdir?: string, env?: Record<string, string>) {
  expect(hook(command, workdir, env), command).toBeUndefined();
}

/** A rejection must identify its cause and return a refillable outline, when configured. */
function deny(
  command: string,
  detail: RegExp,
  {
    workdir,
    env,
    outline = true,
  }: { workdir?: string; env?: Record<string, string>; outline?: boolean } = {},
) {
  const reason = hook(command, workdir, env);
  expect(reason ?? "", command).toMatch(detail);
  if (outline) {
    const lines = reason?.split("\n").map((line) => line.trim()) ?? [];
    const positions = headings.map((heading) => lines.indexOf(heading));
    expect(positions[0], reason).toBeGreaterThanOrEqual(0);
    expect(positions[1], reason).toBeGreaterThan(positions[0]);
    expect(positions[2], reason).toBeGreaterThan(positions[1]);
    expect(reason, command).toContain(guidance);
  }
  return reason!;
}

test("R03 recognizes PR mutations, honors help and dry-run, and ignores quoted commands", () => {
  configure();
  for (const verb of ["create", "new"]) {
    const command = "gh pr " + verb;
    deny(command + " " + bodyArg(body), missingTitle);
    allow(command + " --help");
    allow(command + " --dry-run");
    deny(command + " --dry-run=false " + bodyArg(body), missingTitle);
  }
  deny(edit("--title bad"), invalidTitle);
  for (const command of [
    edit("--help"),
    "gh pr view",
    "gh pr list",
    "printf '%s\\n' 'gh pr create'",
    create(titleArg + " " + bodyArg(body + "\nQuoted 'text'; x && y | z > file $(echo sample)\n")),
  ])
    allow(command);
}, 20_000);

test("R04 resolves the command's working directory and applies omitted and empty repo scopes", () => {
  configure();
  const command = create(bodyArg(body));
  deny(command, missingTitle, { workdir: subdir });
  for (const dir of [docs, s.work, unregistered, outside]) allow(command, dir);
  for (const rules of [
    { title_pattern: titlePattern, required_headings: headings, guidance },
    { ...defaultRules, repos: [] },
  ]) {
    configure(rules);
    for (const dir of [subdir, docs]) deny(command, missingTitle, { workdir: dir });
    for (const dir of [unregistered, outside]) allow(command, dir);
  }
});

test("R05 matches exact origins and gives explicit repository options priority", () => {
  configure();
  const args = bodyArg(body);
  for (const [option, dir] of [
    ["-R ", docs],
    ["--repo=", unregistered],
  ]) {
    deny(create(option + appRemote + " " + args), missingTitle, { workdir: dir });
  }
  for (const remote of [
    docsRemote,
    "git.example.invalid/team/missing",
    "git.example.invalid/other/app",
    "alt.example.invalid/team/app",
  ])
    allow(create("-R " + remote + " " + args));
  deny("GH_HOST=git.example.invalid " + create("-R team/app " + args), missingTitle, { workdir: docs });
  allow("GH_HOST=alt.example.invalid " + create("-R team/app " + args));
  allow("GH_REPO=" + docsRemote + " " + create(args));
  deny("GH_REPO=" + appRemote + " " + create(args), missingTitle, { workdir: unregistered });
  deny("GH_REPO=" + docsRemote + " " + create("-R " + appRemote + " " + args), missingTitle, {
    workdir: docs,
  });
  allow("GH_REPO=" + appRemote + " " + create("-R " + docsRemote + " " + args));
  deny(create(args), missingTitle, { workdir: docs, env: { GH_REPO: appRemote } });
});

test("R06 omission and repository exclusion preserve the baseline Guard decisions", () => {
  // The v0.8.4 hook returned no output for these PR calls and this exact reason for the Git fuse.
  const compatible = [
    create(),
    "gh pr new",
    edit("--title bad"),
    edit("--body bad"),
    "gh pr list",
    "gh pr view 12",
  ];
  const force = "git push --force origin main";
  for (const policy of [null, { ...defaultRules, repos: ["docs"] }]) {
    configure(policy);
    for (const command of compatible) allow(command);
    expect(hook(force)).toBe(forcePush);
  }
  configure();
  expect(hook(force)).toBe(forcePush);
});

test("G01 create and new require an explicit conforming title, including when fill is requested", () => {
  configure();
  for (const verb of ["create", "new"]) {
    const command = "gh pr " + verb + " ";
    allow(command + good);
    deny(command + "-t 'bad title' " + bodyArg(body), invalidTitle);
    for (const fill of ["", "--fill ", "-f ", "--fill-first ", "--fill-verbose "]) {
      deny(command + fill + bodyArg(body), missingTitle);
    }
    allow(command + good);
  }
  configure({ title_pattern: titlePattern });
  allow(create(titleArg));
  deny(create("-t bad"), invalidTitle, { outline: false });
}, 30_000);

test("G02 draft defaults to allowed and explicit constraints apply to both create aliases", () => {
  for (const policy of [defaultRules, { ...defaultRules, disallow_draft: false }]) {
    configure(policy);
    allow(create("--draft " + good));
  }
  configure({ ...defaultRules, disallow_draft: true });
  deny(create("--draft " + good), invalidDraft);
  deny("gh pr new -d " + good, invalidDraft);
  allow(create(good));
  allow("gh pr new --draft=false " + good);
  configure({ disallow_draft: true });
  allow(create());
  deny(create("--draft"), invalidDraft, { outline: false });
});

test("G03 requires verifiable body input and treats stdin as unavailable", () => {
  configure();
  for (const args of ["", "--fill", "-f", "--fill-first", "--fill-verbose", "--web"]) {
    deny(create(titleArg + " " + args), missingBody);
  }
  const stdin = deny(create(titleArg + " --body-file -"), /stdin|standard input|标准输入/i);
  expect(stdin).toMatch(/--body(?!-file)|explicit body|显式[^\n]*正文/i);
  allow(create(good));
  configure({ required_headings: headings });
  allow(create(bodyArg(body)));
});

test("G04 rejects unexpanded shell words and permits quoted literal dollar signs", () => {
  configure();
  const dollar = "$EXAMPLE";
  for (const expansion of [dollar, "$(printf fixture)"]) {
    deny(create('-t "feat: ' + expansion + '" ' + bodyArg(body)), staticValue);
    deny(create(titleArg + ' -b "' + body + expansion + '"'), staticValue);
    s.privateFile("app/subdir/" + expansion + ".md", body);
    deny(create(titleArg + ' -F "' + expansion + '.md"'), staticValue);
  }
  allow(create("-t " + quote(title + " " + dollar) + " " + bodyArg(body + dollar)));
  allow(create(good));
});

test("G05 edit validates only changed fields and accepts corrected edits", () => {
  configure();
  allow(edit("--add-label sample --remove-label old --base main --milestone sample"));
  deny(edit("--title bad"), invalidTitle);
  allow(edit(titleArg));
  for (const args of [bodyArg(summary + impact), titleArg + " " + bodyArg(summary + impact)]) {
    deny(edit(args), missingChanges);
  }
  allow(edit(bodyArg(body)));
  const path = "edit.md";
  s.privateFile("app/subdir/" + path, summary + impact);
  deny(edit(fileArg(path)), missingChanges);
  s.privateFile("app/subdir/" + path, body);
  allow(edit(fileArg(path)));
});

test("F01 matches complete heading lines and enforces the configured order for inline and file bodies", () => {
  const padded = body.replace("## Changes", "  ## Changes \t");
  const reversed = summary + impact + changes;
  for (const getBodyArg of [
    bodyArg,
    (text: string) => {
      s.privateFile("app/subdir/order.md", text);
      return fileArg("order.md");
    },
  ]) {
    const command = (text: string) => create(titleArg + " " + getBodyArg(text));
    for (const policy of [defaultRules, { ...defaultRules, ordered: true }]) {
      configure(policy);
      allow(command(padded));
      deny(command(reversed), order);
      for (const heading of ["## Changes later", "mention ## Changes in text"]) {
        deny(command(body.replace("## Changes", heading)), missingChanges);
      }
    }
    configure({ ...defaultRules, ordered: false });
    allow(command(reversed));
  }
}, 30_000);

test("F02 excludes headings and content inside both kinds of code fences", () => {
  configure();
  const command = (text: string) => create(titleArg + " " + bodyArg(text));
  for (const fence of ["\x60\x60\x60", "~~~"]) {
    const fenced = (content: string) => fence + "text\n" + content + fence + "\n";
    deny(command(summary + fenced(changes) + impact), missingChanges);
    allow(command(summary + fenced("example\n") + changes + impact));
    const fencedBody = summary + "## Changes\n" + fenced("Example text.\n");
    deny(command(fencedBody + impact), emptyChanges);
    allow(command(fencedBody + "Describe the change after the fence.\n" + impact));
  }
});

test("F03 detects empty sections before peer or parent headings, section breaks, and EOF", () => {
  configure();
  const command = (text: string) => create(titleArg + " " + bodyArg(text));
  for (const afterChanges of [
    "",
    " \t\n\n",
    "## Optional\nPeer body.\n",
    "# Optional\nParent body.\n",
    "---\nText after the break.\n",
  ]) {
    const prefix = summary + "## Changes\n";
    deny(command(prefix + afterChanges + impact), emptyChanges);
    allow(command(prefix + "Text under Changes.\n" + afterChanges + impact));
  }
  deny(command(summary + changes + "## Impact"), emptyImpact);
  allow(command(summary + "## Changes\n### Detail\nText under a child heading.\n" + impact));
  allow(command(body));
});

test("F04 requires a separate tool call to write a body file, even when the old contents pass", () => {
  configure();
  const relative = "app/subdir/separate.md";
  const path = join(s.work, relative);
  const read = create(titleArg + " --body-file separate.md");
  const combined = "cat > separate.md <<'EOF' && " + read + "\n" + body + "EOF\n";
  const separate = /separat|independent|first write|单独|独立/i;
  const missing = deny(combined, separate);
  expect(missing).toMatch(/gh pr create\s+--body-file|gh pr create[^\n]*--body-file/i);
  expect(existsSync(path)).toBe(false);
  const old = body + "\nExisting fixture text.\n";
  s.privateFile(relative, old);
  const existing = deny(combined, separate);
  expect(existing).toMatch(/gh pr create\s+--body-file|gh pr create[^\n]*--body-file/i);
  expect(s.read(relative)).toBe(old);
  s.privateFile(relative, body);
  allow(read);
  allow("cat separate.md && " + read);
});

test("F05 reads only bounded regular files from the workbench and the resolved checkout", () => {
  configure();
  const command = (path: string) => create(titleArg + " " + fileArg(path));
  s.privateFile("app/subdir/local.md", body);
  const shared = s.privateFile("workbench-body.md", body);
  allow(command("local.md"));
  allow(command(shared));

  const checkout = join(outside, "linked");
  s.git(app, "worktree", "add", "--detach", checkout);
  const linkedSubdir = join(checkout, "subdir");
  mkdirSync(linkedSubdir);
  const linkedBody = join(linkedSubdir, "local.md");
  writeFileSync(linkedBody, body);
  allow(command("local.md"), linkedSubdir);
  writeFileSync(linkedBody, summary + impact);
  deny(command("local.md"), missingChanges, { workdir: linkedSubdir });
  writeFileSync(linkedBody, body);
  allow(command("local.md"), linkedSubdir);

  deny(command("missing.md"), fileFailure);
  deny(command("."), fileFailure);
  const sized = join(subdir, "sized.md");
  writeFileSync(sized, body + "a".repeat(128 * 1024));
  allow(command(sized));
  writeFileSync(sized, body + "a".repeat(256 * 1024));
  deny(command(sized), /size|bytes|KiB|大小|字节|上限/i);
});

test.skipIf(process.getuid?.() === 0)("F05 refuses files unreadable to the hook identity", () => {
  configure();
  const unreadable = s.privateFile("app/subdir/unreadable.md", body);
  chmodSync(unreadable, 0o000);
  expect(() => readFileSync(unreadable)).toThrow();
  try {
    deny(create(titleArg + " " + fileArg(unreadable)), fileFailure);
  } finally {
    chmodSync(unreadable, 0o600);
  }
  allow(create(titleArg + " " + fileArg(unreadable)));
});

/** Scan any Guard records without using the body file itself as evidence. */
function containsMarker(dir: string, marker: string): boolean {
  if (!existsSync(dir)) return false;
  return readdirSync(dir, { withFileTypes: true }).some((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return containsMarker(path, marker);
    return entry.isFile() && readFileSync(path).includes(marker);
  });
}

test("F06 denies direct and symlink escapes without disclosing the outside body", () => {
  configure();
  const marker = "External body fixture text 94f23c5c";
  const forbidden = join(outside, "outside-body.md");
  writeFileSync(forbidden, body + marker + "\n");
  const link = join(subdir, "linked-outside.md");
  symlinkSync(forbidden, link);
  for (const file of [link, forbidden]) {
    const reason = deny(create(titleArg + " " + fileArg(file)), boundary);
    expect(reason).not.toContain(marker);
  }
  expect(containsMarker(join(s.work, ".workbench"), marker)).toBe(false);
  allow(create(titleArg + " " + fileArg(s.privateFile("app/subdir/inside.md", body + marker + "\n"))));
});

test("F07 uses local Git and skips origin queries when the PR template is inactive", () => {
  configure();
  const log = join(s.root, "git-calls");
  const network = join(s.root, "unexpected-network-client");
  const env = { PR_FIXTURE_GIT_LOG: log, PR_FIXTURE_NETWORK_LOG: network };
  writeFileSync(
    join(s.bin, "git"),
    '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$PR_FIXTURE_GIT_LOG"\nexec ' +
      quote(developerGit || "/usr/bin/git") +
      ' "$@"\n',
    { mode: 0o755 },
  );
  for (const tool of ["gh", "curl", "wget", "ssh"]) {
    writeFileSync(
      join(s.bin, tool),
      '#!/bin/sh\nprintf "%s\\n" "$0" >> "$PR_FIXTURE_NETWORK_LOG"\nexit 127\n',
      { mode: 0o755 },
    );
  }
  const file = "budget.md";
  const relative = "app/subdir/" + file;
  const args = "-R " + appRemote + " " + titleArg + " " + fileArg(file);
  const matchesOriginQuery = /(?:^|\s)remote\s+get-url\s+origin\b/;
  const gitCalls = () => (existsSync(log) ? readFileSync(log, "utf8") : "");
  s.privateFile(relative, body);

  const start = performance.now();
  configure(null);
  allow(create(args), subdir, env);
  expect(gitCalls()).not.toMatch(matchesOriginQuery);
  configure();
  allow("gh pr comment " + args, subdir, env);
  expect(gitCalls()).not.toMatch(matchesOriginQuery);
  allow(create(args), subdir, env);
  expect(gitCalls()).toMatch(matchesOriginQuery);
  expect(performance.now() - start).toBeLessThan(GUARD_BUDGET_MS);

  s.privateFile(relative, summary + impact);
  allow(create(args.replace(appRemote, "alt.example.invalid/team/app")), subdir, env);
  deny(create(args), missingChanges, { env });
  expect(existsSync(network)).toBe(false);
}, 30_000);
