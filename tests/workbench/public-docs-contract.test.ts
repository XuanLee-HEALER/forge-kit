import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { kit } from "../helpers/sandbox";

const read = (path: string) => readFileSync(join(kit, path), "utf8");

test("G01/G02 project governance covers release history, contribution, security, and GitHub templates", () => {
  const changelog = read("CHANGELOG.md");
  expect(changelog.match(/^## .+$/m)?.[0]).toBe("## [0.13.34]");
  expect(changelog.match(/^## \[0\.13\.34\]$/gm)).toHaveLength(1);
  expect(changelog.match(/^## \[0\.13\.33\]$/gm)).toHaveLength(1);
  expect(changelog.match(/^## \[0\.13\.32\]$/gm)).toHaveLength(1);
  expect(changelog.match(/^## \[0\.13\.31\]$/gm)).toHaveLength(1);
  for (let patch = 0; patch <= 13; patch++) {
    expect(changelog).toMatch(new RegExp(`^## v0\\.13\\.${patch}(?:\\s|$)`, "m"));
  }
  expect(changelog).toMatch(/^## v0\.13\.11.*2026-12-26$/m);
  expect(changelog).toMatch(/^## v0\.13\.12.*2026-12-26$/m);
  const releaseTitle = /^## v0\.13\.13 — 2026-12-26$/m;
  expect(changelog.match(/^## v0\.13\.13(?:\s|$).*$/gm)).toHaveLength(1);
  expect(changelog).toMatch(releaseTitle);
  const release = changelog.split(releaseTitle)[1]!.split(/^## /m)[0]!;
  for (const concept of [
    /pr-triage|external PR triage skill/i,
    /首屏|五条规则|entry|front.load|five (?:decision )?rules/i,
    /triage-playbook\.md|手册|playbook/i,
    /软保护|软熔断|软计数|soft (?:guard|protection|counter|budget)/i,
  ]) {
    expect(release).toMatch(concept);
  }
  const contributing = read("CONTRIBUTING.md");
  for (const item of [
    "macOS",
    "Bun",
    "just",
    "mdBook",
    "main",
    "pull request",
    "Conventional Commits",
    "just check",
    "just ci",
    "MITNC-1.0",
  ])
    expect(contributing).toContain(item);
  const security = read("SECURITY.md");
  for (const item of [
    "local-first",
    "loopback",
    "does not provide user authentication",
    "Do not forward",
    "physical fuse",
    "tool-call boundary",
    "/security/advisories/new",
  ])
    expect(security).toContain(item);

  expect(read(".github/PULL_REQUEST_TEMPLATE.md").match(/^## .+$/gm)).toEqual([
    "## Summary",
    "## Changes",
    "## Verification",
  ]);
  for (const name of ["bug_report", "feature_request"]) {
    const issue = parse(read(`.github/ISSUE_TEMPLATE/${name}.yml`));
    expect(issue.name).toBeTruthy();
    expect(issue.body.length).toBeGreaterThan(0);
  }
  expect(parse(read(".github/ISSUE_TEMPLATE/config.yml"))).toHaveProperty("blank_issues_enabled");
  expect(parse(read(".github/dependabot.yml"))).toMatchObject({
    version: 2,
    updates: expect.arrayContaining([expect.objectContaining({ "package-ecosystem": "github-actions" })]),
  });
});

const expectedChapters = [
  "README.md",
  "00-start/installation.md",
  "00-start/quick-start.md",
  "01-foundations/workflow-philosophy.md",
  "01-foundations/git-and-codex.md",
  "01-foundations/agent-first-design.md",
  "02-workflow/ledger-and-evidence.md",
  "02-workflow/spec-and-freeze.md",
  "02-workflow/phases-subtasks-memory.md",
  "02-workflow/review-and-security.md",
  "02-workflow/causal-verification.md",
  "02-workflow/delivery-and-guard.md",
  "03-control-plane/workbench-and-config.md",
  "03-control-plane/observatory.md",
  "03-control-plane/rex.md",
  "04-vision/roadmap-and-closing.md",
  "99-appendix/cli-and-troubleshooting.md",
  "99-appendix/architecture-and-maintenance.md",
];

function chapterPaths(summary: string) {
  return Array.from(summary.matchAll(/\]\(([^()]+\.md)\)/g), ([, path]) => path);
}

/** Validate both the independent navigation order and every source page. */
function navigationProblems(chapters: string[], sources: string[]) {
  const problems: string[] = [];
  for (const chapter of expectedChapters) {
    if (!sources.includes(chapter)) problems.push(`missing source: ${chapter}`);
    const count = chapters.filter((path) => path === chapter).length;
    if (count !== 1) problems.push(`navigation count ${count}: ${chapter}`);
  }
  for (const source of sources)
    if (!expectedChapters.includes(source)) problems.push(`unexpected source: ${source}`);
  for (const chapter of chapters)
    if (!expectedChapters.includes(chapter)) problems.push(`unexpected navigation: ${chapter}`);
  if (problems.length === 0)
    for (const [index, chapter] of chapters.entries())
      if (chapter !== expectedChapters[index]) problems.push(`out of order at ${index + 1}: ${chapter}`);
  return problems;
}

test("T02 Book navigation covers exactly the ordered eighteen source pages", () => {
  const summary = read("docs/src/SUMMARY.md");
  const chapters = chapterPaths(summary);
  const sources = Array.from(
    new Bun.Glob("**/*.md").scanSync({ cwd: join(kit, "docs/src"), dot: true, onlyFiles: true }),
  ).filter((page) => page !== "SUMMARY.md");
  expect(navigationProblems(chapters, sources)).toEqual([]);
  const sections = summary.split(/^# /m).slice(1);
  expect(sections.map((section) => section.split("\n")[0])).toEqual([
    "目录",
    "开始使用",
    "一、理念、基座与设计哲学",
    "二、完整开发流程",
    "三、工作台与人类控制面",
    "四、总结与未来展望",
  ]);
  expect(sections.map(chapterPaths)).toEqual([
    expectedChapters.slice(0, 1),
    expectedChapters.slice(1, 3),
    expectedChapters.slice(3, 6),
    expectedChapters.slice(6, 12),
    expectedChapters.slice(12, 15),
    expectedChapters.slice(15),
  ]);
  const [, appendices] = summary.split(/^---$/m);
  expect(chapterPaths(appendices)).toEqual(expectedChapters.slice(-2));
  expect(appendices.match(/^\[/gm)).toHaveLength(2);
  for (const [, title, chapter] of summary.matchAll(/\[([^\]]+)\]\(([^()]+\.md)\)/g))
    expect(read(`docs/src/${chapter}`).match(/^# (.+)$/m)?.[1], chapter).toBe(title);
  expect(Bun.TOML.parse(read("docs/book.toml"))).toMatchObject({
    book: { title: "ForgeKit：AI 时代的确定性开发工作流" },
  });
});

test("T02 navigation checker detects missing, duplicate, reordered and orphan pages", () => {
  const [first, second, ...rest] = expectedChapters;
  expect(navigationProblems(expectedChapters, [second, ...rest])).toContain(`missing source: ${first}`);
  expect(navigationProblems([first, ...expectedChapters], expectedChapters)).toContain(
    `navigation count 2: ${first}`,
  );
  expect(navigationProblems([second, first, ...rest], expectedChapters)).toContain(
    `out of order at 1: ${second}`,
  );
  expect(navigationProblems(expectedChapters, [...expectedChapters, ".extra/orphan.md"])).toContain(
    "unexpected source: .extra/orphan.md",
  );
  expect(navigationProblems([first, ...rest], expectedChapters)).toContain(`navigation count 0: ${second}`);
});

test("B01 Book explains installation, quick start, and current development guidance", () => {
  const introduction = read("docs/src/README.md");
  for (const item of ["v0.13.34", "macOS", "Darwin", "Codex"]) expect(introduction).toContain(item);
  expect(introduction).toMatch(/源码基线为.*v0\.13\.34/);
  expect(introduction).not.toContain("v0.11.6");
  const installation = read("docs/src/00-start/installation.md");
  expect(installation).toMatch(/正式发布后才能通过发行标签下载 v0\.13\.34/);
  expect(installation).toMatch(/发布前须从 v0\.13\.34 源码完成构建与打包/);
  expect(installation).not.toContain("v0.13.28");
  expect(installation).toContain("--version v0.13.34");
  expect(installation).toContain("forge-kit-v0.13.34-darwin.tar.gz");
  expect(installation).toContain('env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"');
  expect(installation).toContain('"$workspace/.workbench/bin/forge" --version');
  expect(installation).toContain('installed_forge="$HOME/.local/bin/forge"');
  for (const item of ["FORGE_BIN_DIR", "FORGE_KIT_ROOT", "kit_version", "kit_root"])
    expect(installation).toContain(item);
  const verifyGuide = read("docs/src/02-workflow/causal-verification.md");
  expect(verifyGuide).toMatch(/阶段依赖.*DAG.*依赖必须先于消费阶段/);
  expect(verifyGuide).toContain("depends_on: [build]");
  expect(verifyGuide).toMatch(/默认继续串行(?:执行|运行).*未豁免失败.*整轮失败/);
  expect(verifyGuide).toMatch(/显式 `?false`? 可覆盖全局 `?true`?/);
  expect(verifyGuide).toMatch(/meta\.selected_stages.*skipped_stages.*blocked_stages.*meta\.stages/);
  const instanceGuide = read("docs/src/03-control-plane/workbench-and-config.md");
  expect(instanceGuide).toContain("depends_on: [staticCheck]");
  expect(instanceGuide).toContain("fail_fast: false");
  const childGuide = read("docs/src/02-workflow/phases-subtasks-memory.md");
  expect(childGuide).toMatch(/超过 200 行手写生产代码[^\n]*full/);
  expect(childGuide).toMatch(/强制 full 的条件优先.*超过 200 行.*五个以内文件.*不能选 targeted/);
  expect(childGuide).toMatch(/三项轻量条件须同时成立.*scope.md/);
  expect(childGuide).toMatch(
    /同时满足[^\n]*不超过 5 个手写生产文件[^\n]*低风险[^\n]*scope[^\n]*正反验收[^\n]*targeted/,
  );
  const quickStart = read("docs/src/00-start/quick-start.md");
  for (const item of [
    'forge init "$workspace"',
    'forge add-repo "$workspace/repo-a" --workbench "$workspace"',
    'forge add-repo "$workspace/repo-b" --workbench "$workspace"',
    'forge ui serve --cwd "$workspace"',
    "http://127.0.0.1:4318/docs/",
  ])
    expect(quickStart).toContain(item);
  const development = read("docs/src/99-appendix/architecture-and-maintenance.md");
  for (const item of ["just check", "just build", "just package", "just smoke-portable", "GitHub", "main"])
    expect(development).toContain(item);
});

test("B02 English and Chinese landing pages provide the same badges, install and navigation", () => {
  const english = read("README.md");
  const chinese = read("README.zh-CN.md");
  expect(english.split("\n")[0]).toBe("**English** | [简体中文](README.zh-CN.md)");
  expect(chinese.split("\n")[0]).toBe("[English](README.md) | **简体中文**");
  expect(english).toContain("macOS only (Darwin)");
  expect(english).toContain("Built specifically for Codex workflow orchestration");
  expect(english).toContain("Book (Chinese)");
  for (const page of [english, chinese]) {
    for (const badge of ["CI", "Docs", "Release", "macOS only", "OpenAI Codex", "Bun >= 1.4.4", "MITNC-1.0"])
      expect(page).toContain(`![${badge}]`);
    expect(page).toContain(
      "curl -fsSL https://github.com/XuanLee-HEALER/forge-kit/releases/latest/download/install.sh | bash",
    );
    expect(page).toContain("https://xuanlee-healer.github.io/forge-kit/");
    expect(page).toContain("(docs/src/SUMMARY.md)");
    expect(page).toContain("(docs/src/03-control-plane/rex.md)");
    for (const link of ["CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "LICENSE"]) {
      expect(page).toContain(`(${link})`);
      expect(existsSync(join(kit, link))).toBe(true);
    }
    expect(page).toMatch(/```mermaid\n[\s\S]*L0[\s\S]*L1[\s\S]*L2[\s\S]*```/);
    expect(page.match(/^\d+\.\s/gm)).toHaveLength(3);
    expect(page).not.toMatch(/!\[[^\]]*\]\([^\n)]*\.(?:png|jpg|jpeg|webp|gif)(?:\?|\))/);
  }
  for (const item of [
    "Evidence ledger",
    "Specification freeze",
    "amendments",
    "independent reviews",
    "wont_fix",
    "Isolated verification",
    "TIA",
    "Guard physical fuse",
    "Multi-repository",
    "Absorb",
    "Observatory",
    "read-only",
  ])
    expect(english).toContain(item);
  for (const item of [
    "证据账本",
    "规格冻结",
    "增补",
    "独立评审",
    "wont_fix",
    "隔离验证",
    "TIA",
    "物理保险丝",
    "多仓",
    "Absorb",
    "Observatory",
    "只读实时观测",
  ])
    expect(chinese).toContain(item);
});

test("T07 Book defines each risk level used for ordinary review decisions", () => {
  const review = read("docs/src/02-workflow/review-and-security.md");
  const ordinary = review.split(/^## 交付前的独立防护核对$/m)[0];
  const definitions = [
    {
      rule: /^\| L1 \|[^|\n]*预期操作[^|\n]*常见失败[^|\n]*\|$/m,
      missing: ["预期操作", "常见失败"],
    },
    { rule: /^\| L2 \|[^|\n]*自然误操作[^|\n]*\|$/m, missing: ["自然误操作"] },
    {
      rule: /^\| L3 \|[^|\n]*真实业务路径[^|\n]*不可逆[^|\n]*数据损坏[^|\n]*丢失[^|\n]*冻结核心不变量[^|\n]*硬红线[^|\n]*\|$/m,
      missing: ["真实业务路径", "不可逆", "数据损坏", "丢失", "冻结核心不变量", "硬红线"],
    },
  ];
  for (const { rule, missing } of definitions) {
    expect(ordinary, rule.source).toMatch(rule);
    for (const term of missing) {
      const definition = ordinary.match(rule)![0];
      expect(ordinary.replace(definition, definition.replace(term, "")), term).not.toMatch(rule);
    }
  }
});

test("T08 Book describes independent external PR triage and its installed playbook", () => {
  const review = read("docs/src/02-workflow/review-and-security.md");
  const section = review.split(/^## 外部 PR 评审$/m)[1]?.split(/^## /m)[0];
  expect(section).toBeDefined();
  const mustFix = /真实 L1[^。]*硬红线[^。]*Must-Fix/;
  const internalReview = /内部[^。]*review-plan[^。]*固定 Git 范围[^。]*独立评审角色/;
  for (const concept of [
    /pr-triage/,
    /五条规则/,
    /references\/triage-playbook\.md/,
    /独立分诊/,
    /严重度标签和渲染措辞只作评论文本/,
    /四关[^\n]*真实入口(?:与|及)频次.*最坏损失与自愈.*根治.*架构归属与成本副作用/,
    /理论(?:问题|可达).*Won't-Fix/,
    mustFix,
    /Cheap-Fix/,
    /Doc-Only/,
    /Invalid/,
    /首轮只读.*(?:暂停|停等)/,
    /修改与外发分别获准/,
    internalReview,
  ])
    expect(section, concept.source).toMatch(concept);
  for (const missing of ["真实 L1", "硬红线"]) {
    expect(section?.replace(missing, ""), missing).not.toMatch(mustFix);
  }
  for (const missing of ["review-plan", "独立评审角色"]) {
    expect(section?.replace(missing, ""), missing).not.toMatch(internalReview);
  }
  expect(section).not.toContain("references/risk-rubric.md");
  expect(section).toMatch(/软熔断与硬损失.*近似计数或缓存出错即放行的尽力而为.*不能凭.*预算.*升级/);
  expect(section).toMatch(/实际硬计费、权益或配额损失独立说明/);
  expect(section).toMatch(/硬损失或跨系统问题时停止叠加局部补丁/);
  // Installed rules distinguish soft protection from hard promises and require independent judgments.
  const triageRule = read("core/.agents/skills/pr-triage/SKILL.md");
  expect(triageRule).toMatch(/尽力而为.*近似.*缓存出错即放行.*软熔断.*不构成硬计费/);
  expect(triageRule).toMatch(/实际硬损失时按受损承诺判断/);
  const playbook = read("core/.agents/skills/pr-triage/references/triage-playbook.md");
  expect(playbook).toMatch(/停止叠加并注明治理归属/);
  const sync = read("docs/src/03-control-plane/workbench-and-config.md");
  for (const concept of [
    /pr-triage.*references\/triage-playbook\.md.*SKILL\.md/,
    /缺少该手册的旧版同步.*新增/,
    /managed_files.*SHA-256/,
    /重复同步.*文件内容和摘要/,
    /forge instance show skill pr-triage --json/,
    /描述、正文、路径和来源.*相对路径读取资源/,
  ])
    expect(sync, concept.source).toMatch(concept);
  const summary = read("docs/src/SUMMARY.md");
  for (const chapter of ["02-workflow/review-and-security.md", "03-control-plane/workbench-and-config.md"]) {
    expect(summary).toContain(`(${chapter})`);
    expect(existsSync(join(kit, "docs/src", chapter))).toBe(true);
  }
});

test("T11 release version, protected files and public documentation agree with the frozen scope", () => {
  expect(JSON.parse(read("package.json")).version).toBe("0.13.34");
  expect(Bun.TOML.parse(read("kit.toml"))).toMatchObject({ kit: { version: "0.13.34" } });
  // SHA-256 of the approved current README link targets and unchanged core rules.
  const protectedFiles = {
    "README.md": "e4357fffc214aa04af622fc033f9dec4b1e70837bc1e9f7f6bc4b6db9bc6caa1",
    "README.zh-CN.md": "b56a97b9dbb418cd7d89e6432113fa90e61a8ad5be8d898d0c8b6a29990e4134",
    "core/AGENTS.md": "b1be629c8fae05af54dcfce63cd4fc29c79187656b3d306ee7af6cb74f722664",
  };
  for (const [path, hash] of Object.entries(protectedFiles)) {
    expect(
      createHash("sha256")
        .update(readFileSync(join(kit, path)))
        .digest("hex"),
      path,
    ).toBe(hash);
  }
  // Reverse the only approved change to recover both frozen README baselines byte for byte.
  const historicalReadmeHashes = {
    "README.md": "2ee1258200be4151f1b0d5140da2f67f29044d334e3af99077592adcadd659e2",
    "README.zh-CN.md": "3ad7a4ac59c25db576989531f9b9907f1d55aa14ec5adf8ba7c620b7da0bcc87",
  };
  for (const [path, hash] of Object.entries(historicalReadmeHashes)) {
    const previous = read(path).replace("(docs/src/03-control-plane/rex.md)", "(docs/src/00-start/rex.md)");
    expect(createHash("sha256").update(previous).digest("hex"), path).toBe(hash);
  }
  expect(readFileSync(join(kit, "core/AGENTS.md")).length).toBe(7737);
  const freeze = read("docs/src/02-workflow/spec-and-freeze.md");
  const review = read("docs/src/02-workflow/review-and-security.md");
  const verify = read("docs/src/02-workflow/causal-verification.md");
  const cli = read("docs/src/99-appendix/cli-and-troubleshooting.md");
  // The sequence of release entries and introduction identify the candidate version.
  expect(read("docs/src/README.md")).toContain("v0.13.34");
  for (const body of [freeze, review, verify]) expect(body).not.toContain("v0.13.33 源码基线");
  expect(freeze).toMatch(/amend --repo[^\n]*重复指定已挂载仓[^\n]*省略时作用于全任务/);
  expect(cli).toMatch(/非法或未挂载的仓使整次修订失败/);
  const phases = read("docs/src/02-workflow/phases-subtasks-memory.md");
  expect(phases).toMatch(/(?:amend|修订).*重冻.*(?:合法|有效的?)签收前缀/);
  expect(phases).toMatch(/(?:新提交|后续提交|新增提交).*补齐评审覆盖/);
  expect(verify).toMatch(/清理投入不得超过验收本身[^\n]*直接资源不得改列派生残余/);
  expect(cli).toMatch(/amend[^\n]*--repo[^\n]*省略则影响全任务评审/);
});
