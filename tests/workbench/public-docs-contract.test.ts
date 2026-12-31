import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { kit } from "../helpers/sandbox";

const read = (path: string) => readFileSync(join(kit, path), "utf8");

test("G01/G02 project governance covers release history, contribution, security, and GitHub templates", () => {
  const changelog = read("CHANGELOG.md");
  expect(changelog.match(/^## .+$/m)?.[0]).toBe("## [0.13.33]");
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

test("B01 Book navigation includes installation, quick start, and current development guidance", () => {
  const summary = read("docs/src/SUMMARY.md");
  for (const [, path] of summary.matchAll(/\]\(([^()]+\.md)\)/g)) {
    expect(existsSync(join(kit, "docs/src", path)), path).toBe(true);
  }
  for (const chapter of [
    "00-start/installation.md",
    "00-start/quick-start.md",
    "04-operations/development-and-testing.md",
  ])
    expect(summary).toContain(chapter);
  const introduction = read("docs/src/README.md");
  for (const item of ["v0.13.33", "macOS", "Darwin", "Codex"]) expect(introduction).toContain(item);
  expect(introduction).toMatch(/源码基线为.*v0\.13\.33/);
  expect(introduction).not.toContain("v0.11.6");
  const installation = read("docs/src/00-start/installation.md");
  expect(installation).toMatch(/v0\.13\.33 源码基线.*已发布的 v0\.13\.28/);
  expect(installation).toContain("--version v0.13.28");
  expect(installation).toContain("forge-kit-v0.13.28-darwin.tar.gz");
  expect(installation).toContain('env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"');
  expect(installation).toContain('"$workspace/.workbench/bin/forge" --version');
  expect(installation).toContain('installed_forge="$HOME/.local/bin/forge"');
  for (const item of ["FORGE_BIN_DIR", "FORGE_KIT_ROOT", "kit_version", "kit_root"])
    expect(installation).toContain(item);
  const verifyGuide = read("docs/src/02-engine/verify-and-fixtures.md");
  expect(verifyGuide).toContain("extensions.stages.<id>.depends_on");
  expect(verifyGuide).toMatch(/默认继续串行执行.*未豁免失败.*整轮失败/);
  expect(verifyGuide).toMatch(/显式 `false` 可覆盖全局 `true`/);
  expect(verifyGuide).toContain("meta.blocked_stages");
  const instanceGuide = read("docs/src/03-workbench/instance-and-sync.md");
  expect(instanceGuide).toContain("depends_on: [staticCheck]");
  expect(instanceGuide).toContain("fail_fast: false");
  const childGuide = read("docs/src/02-engine/parent-child-and-memory.md");
  expect(childGuide).toMatch(/强制完整模式优先/);
  expect(childGuide).toMatch(/超过 200 行手写生产代码.*即便不超过 5 个文件/);
  expect(childGuide).toMatch(/三项同时满足.*scope.md.*正反验收/);
  const quickStart = read("docs/src/00-start/quick-start.md");
  for (const item of [
    'forge init "$workspace"',
    'forge add-repo "$workspace/repo-a" --workbench "$workspace"',
    'forge add-repo "$workspace/repo-b" --workbench "$workspace"',
    'forge ui serve --cwd "$workspace"',
    "http://127.0.0.1:4318/docs/",
  ])
    expect(quickStart).toContain(item);
  const development = read("docs/src/04-operations/development-and-testing.md");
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

test("T08 Book describes independent external PR triage and its installed playbook", () => {
  const review = read("docs/src/02-engine/review-model.md");
  const section = review.split(/^### 外部 PR 评审分诊$/m)[1]?.split(/^## /m)[0];
  expect(section).toBeDefined();
  for (const concept of [
    /v0\.13\.13/,
    /pr-triage/,
    /五条规则/,
    /references\/triage-playbook\.md/,
    /独立完成外部分诊/,
    /外部严重度标签.*渲染措辞/,
    /真实入口与频次.*最坏损失与自愈.*根治.*架构归属.*成本副作用.*四关/,
    /理论问题.*Won't-Fix.*真实 L1.*硬红线.*Must-Fix/,
    /Cheap-Fix/,
    /Doc-Only/,
    /Invalid/,
    /首轮只读.*暂停/,
    /修改与外发分别获准/,
    /内部 `review-plan`.*固定 Git 范围.*独立评审角色/,
  ])
    expect(section, concept.source).toMatch(concept);
  expect(section).not.toContain("references/risk-rubric.md");
  expect(review).toMatch(/尽力而为.*近似.*缓存出错即放行.*软熔断.*不构成硬计费/);
  expect(review).toMatch(/实际硬损失.*受损承诺.*停止叠加/);
  const sync = read("docs/src/03-workbench/instance-and-sync.md");
  for (const concept of [
    /v0\.13\.13.*pr-triage.*references\/triage-playbook\.md.*SKILL\.md/,
    /旧版同步.*新增/,
    /managed_files.*SHA-256/,
    /重复同步.*文件内容和摘要/,
    /forge instance show skill pr-triage --json/,
    /描述、正文、路径和来源.*相对路径读取资源/,
  ])
    expect(sync, concept.source).toMatch(concept);
  const summary = read("docs/src/SUMMARY.md");
  for (const chapter of ["02-engine/review-model.md", "03-workbench/instance-and-sync.md"]) {
    expect(summary).toContain(`(${chapter})`);
    expect(existsSync(join(kit, "docs/src", chapter))).toBe(true);
  }
});

test("T11 release version, protected files and public documentation agree with the frozen scope", () => {
  expect(JSON.parse(read("package.json")).version).toBe("0.13.33");
  expect(Bun.TOML.parse(read("kit.toml"))).toMatchObject({ kit: { version: "0.13.33" } });
  // SHA-256 of the unchanged files in the frozen release baseline.
  const protectedFiles = {
    "README.md": "2ee1258200be4151f1b0d5140da2f67f29044d334e3af99077592adcadd659e2",
    "README.zh-CN.md": "3ad7a4ac59c25db576989531f9b9907f1d55aa14ec5adf8ba7c620b7da0bcc87",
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
  expect(readFileSync(join(kit, "core/AGENTS.md")).length).toBe(7737);
  const freeze = read("docs/src/02-engine/spec-and-freeze.md");
  const review = read("docs/src/02-engine/review-model.md");
  const verify = read("docs/src/02-engine/verify-and-fixtures.md");
  const cli = read("docs/src/04-operations/cli-and-troubleshooting.md");
  for (const body of [freeze, review, verify, read("docs/src/README.md")]) expect(body).toContain("v0.13.33");
  expect(freeze).toMatch(/可重复指定 `--repo <repo>`[^\n]*非法或未挂载[^\n]*整次修订失败[^\n]*全任务/);
  expect(review).toMatch(/amend 及重冻均保留有效签收前缀[^\n]*B 后续新增提交仍需覆盖/);
  expect(verify).toMatch(/清理投入不得超过验收本身[^\n]*直接资源不得改列派生残余/);
  expect(cli).toMatch(/amend[^\n]*--repo[^\n]*省略则影响全任务评审/);
});
