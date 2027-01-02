import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import { currentVersion } from "../helpers/current-version";
import { parse } from "yaml";
import { kit } from "../helpers/sandbox";

const read = (path: string) => readFileSync(join(kit, path), "utf8");

test("G01/G02 project governance covers release history, contribution, security, and GitHub templates", () => {
  const changelog = read("CHANGELOG.md");
  expect(changelog.match(/^## .+$/m)?.[0]).toBe(`## [${currentVersion}]`);
  expect(changelog.split(/^## /m).filter((entry) => entry.startsWith(`[${currentVersion}]\n`))).toHaveLength(
    1,
  );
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

// Independent TOC expectations from the approved Book outline.
const expectedChapters: [string, string][] = [
  ["README.md", "序言：从承诺到交付"],
  ["00-start/installation.md", "安装、升级与卸载"],
  ["00-start/quick-start.md", "三分钟上手"],
  ["01-foundations/workflow-philosophy.md", "1. 我对开发工作流的理解"],
  ["01-foundations/git-and-codex.md", "2. 两大物理基座：Git 与 Codex"],
  ["01-foundations/agent-first-design.md", "3. Agent-First 的系统设计"],
  ["02-workflow/ledger-and-evidence.md", "4. 任务账本与不可变证据"],
  ["02-workflow/spec-and-freeze.md", "5. 规格对齐、独立派生与冻结"],
  ["02-workflow/phases-subtasks-memory.md", "6. 阶段检查点、父子协作与长程记忆"],
  ["02-workflow/review-and-security.md", "7. 固定版本评审与交付前安全核对"],
  ["02-workflow/partitioned-review.md", "8. 分片评审与 Review Controller"],
  ["02-workflow/causal-verification.md", "9. 因果验证与隔离执行"],
  ["02-workflow/incremental-acceptance.md", "10. 验收体系与增量验收"],
  ["02-workflow/delivery-and-guard.md", "11. 受控交付与物理护栏"],
  ["03-control-plane/workbench-and-config.md", "12. 工作台配置、扩展与按需活地图"],
  ["03-control-plane/observatory.md", "13. Observatory 四层观测台与成本归因"],
  ["03-control-plane/rex.md", "14. Rex 原生终端协作"],
  ["04-vision/roadmap-and-closing.md", "15. 总结与未来展望：走向需求端与运维端"],
  ["99-appendix/cli-and-troubleshooting.md", "附录 A：CLI 速查与常见排障"],
  ["99-appendix/architecture-and-maintenance.md", "附录 B：源码架构、模块边界与自举维护"],
];

function markdown(body: string) {
  const headings: { title: string; level: number }[] = [];
  const links: [string, string][] = [];
  Bun.markdown.render(body, {
    heading: (title, { level }) => {
      headings.push({ title, level });
      return "";
    },
    link: (title, { href }) => {
      links.push([href, title]);
      return title;
    },
    image: (title, { src }) => {
      links.push([src, title]);
      return title;
    },
    text: (text) => text,
    codespan: (text) => text,
  });
  return { headings, links };
}

const bookRoot = join(kit, "docs/src");
function bookPages() {
  return new Map(
    Array.from(new Bun.Glob("**/*.md").scanSync({ cwd: bookRoot, dot: true, onlyFiles: true }), (path) => [
      path,
      readFileSync(join(bookRoot, path), "utf8"),
    ]),
  );
}

function navigationProblems(pages: Map<string, string>) {
  const problems: string[] = [];
  const chapters = markdown(pages.get("SUMMARY.md") ?? "").links;
  if (JSON.stringify(chapters) !== JSON.stringify(expectedChapters)) problems.push("ordered navigation");
  const expectedPaths = expectedChapters.map(([path]) => path);
  for (const path of pages.keys())
    if (path !== "SUMMARY.md" && !expectedPaths.includes(path)) problems.push(`orphan: ${path}`);
  for (const [path, title] of expectedChapters) {
    const body = pages.get(path);
    if (body === undefined) problems.push(`missing: ${path}`);
    else if (
      JSON.stringify(
        markdown(body)
          .headings.filter((h) => h.level === 1)
          .map((h) => h.title),
      ) !== JSON.stringify([title])
    )
      problems.push(`H1: ${path}`);
  }
  return problems;
}

test("A05/T02 Book navigation covers exactly the ordered twenty source pages", () => {
  const pages = bookPages();
  expect(navigationProblems(pages)).toEqual([]);
  const summary = pages.get("SUMMARY.md")!;
  const sections = summary.split(/^# /m).slice(1);
  expect(sections.map((section) => section.split("\n")[0])).toEqual([
    "目录",
    "开始使用",
    "一、理念、基座与设计哲学",
    "二、完整开发流程",
    "三、工作台与人类控制面",
    "四、总结与未来展望",
  ]);
  expect(sections.map((section) => markdown(section).links)).toEqual([
    expectedChapters.slice(0, 1),
    expectedChapters.slice(1, 3),
    expectedChapters.slice(3, 6),
    expectedChapters.slice(6, 14),
    expectedChapters.slice(14, 17),
    expectedChapters.slice(17),
  ]);
  const [, appendices] = summary.split(/^---$/m);
  expect(markdown(appendices).links).toEqual(expectedChapters.slice(-2));
  expect(appendices.match(/^\[/gm)).toHaveLength(2);
  expect(Bun.TOML.parse(read("docs/book.toml"))).toMatchObject({
    book: { title: "ForgeKit：AI 时代的确定性开发工作流" },
  });
});

test("A05 navigation rejects missing, duplicated, reordered, orphaned and consistently mistitled pages", () => {
  const entries = expectedChapters.map(([path, title]) => [path, `# ${title}\n`] as const);
  const lines = expectedChapters.map(([path, title]) => `[${title}](${path})`);
  const pages = new Map<string, string>([...entries, ["SUMMARY.md", lines.join("\n\n")]]);
  expect(navigationProblems(pages)).toEqual([]);
  const changed = new Map(pages);
  changed.delete("README.md");
  expect(navigationProblems(changed)).toContain("missing: README.md");
  changed.set("README.md", "# 错误标题");
  expect(navigationProblems(changed)).toContain("H1: README.md");
  changed.set("SUMMARY.md", ["[错误标题](README.md)", ...lines.slice(1)].join("\n\n"));
  expect(navigationProblems(changed)).toContain("ordered navigation");
  for (const edited of [[lines[0], ...lines], [lines[1], lines[0], ...lines.slice(2)], lines.slice(1)]) {
    expect(navigationProblems(new Map([...pages, ["SUMMARY.md", edited.join("\n\n")]]))).toContain(
      "ordered navigation",
    );
  }
  expect(navigationProblems(new Map([...pages, [".extra/orphan.md", "# 孤儿"]]))).toContain(
    "orphan: .extra/orphan.md",
  );
});

// mdBook derives heading identifiers from text, retaining Unicode letters, digits, hyphens and underscores.
function anchors(body: string) {
  const ids = new Set<string>();
  for (const { title } of markdown(body).headings) {
    const explicit = title.match(/\{#([^}]+)\}$/)?.[1];
    const base =
      explicit ??
      title
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, "")
        .replace(/ /g, "-");
    let id = base;
    for (let suffix = 1; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
  }
  new HTMLRewriter()
    .on("[id], a[name]", {
      element(element) {
        const id = element.getAttribute("id") ?? element.getAttribute("name");
        if (id) ids.add(id);
      },
    })
    .transform(Bun.markdown.html(body));
  return ids;
}

function brokenLinks(pages: Map<string, string>, resourceExists: (path: string) => boolean) {
  const problems: string[] = [];
  for (const [page, body] of pages) {
    const hrefs: string[] = [];
    new HTMLRewriter()
      .on("[href], [src]", {
        element(element) {
          for (const attribute of ["href", "src"]) {
            const target = element.getAttribute(attribute);
            if (target !== null) hrefs.push(target);
          }
        },
      })
      .transform(Bun.markdown.html(body));
    for (const href of hrefs) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) continue;
      const [rawPath, rawAnchor] = href.split("#", 2);
      try {
        const path = rawPath.split("?")[0];
        const target = path
          ? posix.normalize(posix.join(posix.dirname(page), decodeURIComponent(path)))
          : page;
        const targetBody = pages.get(target);
        if (!href || (targetBody === undefined && !resourceExists(target))) problems.push(`${page}: ${href}`);
        else if (
          rawAnchor !== undefined &&
          (!rawAnchor ||
            (targetBody !== undefined && !anchors(targetBody).has(decodeURIComponent(rawAnchor))))
        )
          problems.push(`${page}: ${href}`);
      } catch {
        problems.push(`${page}: ${href}`);
      }
    }
  }
  return problems;
}

test("A06 Book internal links and anchors resolve", () => {
  expect(
    brokenLinks(bookPages(), (path) => {
      const resource = join(bookRoot, path);
      return (
        !path.startsWith("../") &&
        existsSync(resource) &&
        statSync(resource).isFile() &&
        statSync(resource).size > 0
      );
    }),
  ).toEqual([]);
});

test("A06 validates actual links, including encoded anchors, while ignoring examples and external URLs", () => {
  const pages = new Map([
    [
      "README.md",
      "# 相对链接\n\n[跳转](next.md#%E4%B8%AD%E6%96%87) [同页](#相对链接)\n\n![资源](x.png)\n\n[外站](https://example.org/absent)\n\n```md\n[示例](missing.md)\n```",
    ],
    ["next.md", "# 中文"],
  ]);
  const exists = (path: string) => path === "x.png";
  expect(brokenLinks(pages, exists)).toEqual([]);
  for (const [from, to] of [
    ["next.md", "absent.md"],
    ["#相对链接", "#不存在"],
    ["#%E4%B8%AD%E6%96%87", "#"],
    ["#%E4%B8%AD%E6%96%87", "#不存在"],
  ]) {
    expect(
      brokenLinks(new Map([...pages, ["README.md", pages.get("README.md")!.replace(from, to)]]), exists),
    ).toHaveLength(1);
  }
});

const bannedTerms = ["技能", "阶段签收", "签收链", "活动阶段", "物化"];
const concreteVersion =
  /(?<![\d.])v?\d+\.\d+\.\d+(?!\d|\.\d)|(?:Codex|ForgeKit|Bun|mdBook|React|Tailwind CSS|Base UI|TypeScript|版本)[\s：:`]+v?\d+(?:\.\d+)*(?:\+|\b)/gi;
function contentProblems(page: string, text: string) {
  const problems = bannedTerms.filter((term) => text.includes(term));
  const withoutBaseline = page === "README.md" ? text.replace(`v${currentVersion}`, "") : text;
  if (withoutBaseline.match(concreteVersion)) problems.push("version");
  // Full object IDs and abbreviated hexadecimal IDs in Git or commit context.
  const commitContext =
    /(?:commit|提交|基线|HEAD|源码版本|git (?:show|checkout|reset|diff|log|switch|rev-parse|cherry-pick|revert|merge|rebase))[^\n。]{0,40}?[\s`：:（(]([a-f0-9]{7,40})(?![a-z0-9])/gi;
  if (
    text
      .split(/\n|。/)
      .some(
        (clause) =>
          !/(?:资源|文件|内容)[^。]*(?:摘要|哈希)|(?:SHA-?1|checksum)/i.test(clause) &&
          /(?<![a-z0-9])[a-f0-9]{40}(?![a-z0-9])/i.test(clause),
      ) ||
    [...text.matchAll(commitContext)].some(([, sha]) => /[a-f]/i.test(sha))
  )
    problems.push("commit SHA");
  return problems;
}

test("A07 Book contains no stale terminology, concrete versions outside the foreword or commit SHAs", () => {
  for (const [page, body] of bookPages()) expect(contentProblems(page, body), page).toEqual([]);
  expect(markdown(read("docs/src/README.md")).headings[0].title).toBe(expectedChapters[0][1]);
  expect(read("docs/src/README.md").split(`v${currentVersion}`)).toHaveLength(2);
});

test("A07 rejects each forbidden term, new and old versions, and commit IDs without mistaking placeholders and counts", () => {
  for (const term of bannedTerms) expect(contentProblems("SUMMARY.md", term)).toContain(term);
  for (const version of [
    "v0.13.34",
    "v9.8.7",
    "版本 1.2.3",
    "v9.8.7.",
    "Codex 0.180+",
    "React 19、Tailwind CSS 4",
    "Tailwind CSS 4",
  ])
    expect(contentProblems("next.md", version)).toContain("version");
  for (const sample of [
    "提交 `abc1234`",
    "提交：abc1234",
    "源码版本 `2dcba483`",
    "git show abc1234",
    "git revert abc1234",
    "ab1234cd".repeat(5),
  ])
    expect(contentProblems("README.md", sample)).toContain("commit SHA");
  expect(contentProblems("next.md", "latest <version> 127.0.0.1 200 477ms SHA-256 ab12")).toEqual([]);
  expect(contentProblems("next.md", `文件摘要 ${"ab1234cd".repeat(5)}`)).toEqual([]);
  expect(contentProblems("next.md", "文件摘要 abc1234，计数 1234567，React 与 Tailwind CSS")).toEqual([]);
});

// Check a relationship in the book and exercise the same assertion on independently worded
// positive and negative examples. Human chapter review covers meaning beyond these local relations.
function expectSemantic(body: string, pattern: RegExp, equivalent: string, contradiction: string) {
  expect(body, pattern.source).toMatch(pattern);
  expect(equivalent, pattern.source).toMatch(pattern);
  expect(contradiction, pattern.source).not.toMatch(pattern);
}

test("B01 Book explains installation, quick start, and current development guidance", () => {
  const introduction = read("docs/src/README.md");
  for (const item of [`v${currentVersion}`, "macOS", "Darwin", "Codex"]) expect(introduction).toContain(item);
  expect(introduction).toMatch(/源码基线[^。]*v\d+\.\d+\.\d+/);
  const installation = read("docs/src/00-start/installation.md");
  expect(installation).toContain("latest");
  expect(installation).toMatch(/--version\s+["\`\']?<version>/);
  expectSemantic(
    installation,
    /(?:发布前|尚未发布|未正式发布)[^。]*源码[^。]*(?:构建|打包)/,
    "尚未发布时，从源码进行构建。",
    "尚未发布时只能下载安装包。",
  );
  expect(installation).toMatch(/forge-kit-[^\s]+-darwin\.tar\.gz/);
  expect(installation).toContain('env -u FORGE_KIT_ROOT "$installed_forge" sync "$workspace"');
  expect(installation).toContain('"$workspace/.workbench/bin/forge" --version');
  expect(installation).toContain('installed_forge="$HOME/.local/bin/forge"');
  for (const item of ["FORGE_BIN_DIR", "FORGE_KIT_ROOT", "kit_version", "kit_root"])
    expect(installation).toContain(item);
  const verifyGuide = read("docs/src/02-workflow/causal-verification.md");
  expect(verifyGuide).toContain("DAG");
  expectSemantic(
    verifyGuide,
    /(?:依赖|上游)[^。]*(?:先于|先出现在|排列在|放在)[^。]*(?:消费|下游|依赖它)/,
    "上游阶段排列在下游阶段之前。",
    "下游阶段排列在上游阶段之前。",
  );
  expect(verifyGuide).toMatch(/depends_on: \[\w+\]/);
  const serial =
    /(?:默认|fail_fast[^。]*false)[^。]*(?:继续串行(?:执行|运行)|(?:继续|其余|其他)[^。]*(?:按顺序|依次)(?:执行|运行))/;
  expectSemantic(verifyGuide, serial, "默认其余阶段继续依次运行。", "默认其他阶段继续并行运行。");
  expect("默认继续并行执行其他阶段。").not.toMatch(serial);
  expectSemantic(
    verifyGuide,
    /未豁免[^。；]*失败[^。]*(?:整轮|整次|整体验证|验证结果)[^。]*失败/,
    "存在未豁免的失败，则整体验证以失败结束。",
    "存在未豁免的失败，验证结果仍然成功。",
  );
  const override =
    /(?:仓级|仓库)[^。；]*false[^。；]*(?:(?<!不)可覆盖|(?<!不)能够覆盖|(?<!不)优先于)[^。；]*(?:全局|默认)[^。；]*true/;
  expectSemantic(
    verifyGuide,
    override,
    "仓库配置为 false 时优先于全局的 true。",
    "仓库配置为 false 时仍以全局 true 为准。",
  );
  expect("仓级显式 false 不能覆盖全局 true。").not.toMatch(override);
  const receiptFields =
    /meta\.selected_stages[^。]*skipped_stages[^。]*blocked_stages[^。]*meta\.stages[^。]*分别[^。]*(?:选择|选中)[^。]*跳过[^。]*受阻[^。]*结果/;
  expectSemantic(
    verifyGuide,
    receiptFields,
    "meta.selected_stages、skipped_stages、blocked_stages、meta.stages 分别记录选中、跳过、受阻及执行结果。",
    "meta.selected_stages、skipped_stages、blocked_stages、meta.stages 分别记录选中、受阻、跳过及执行结果。",
  );
  expect(
    "meta.selected_stages、skipped_stages、blocked_stages 及 meta.stages 分别呈现选择、受阻、跳过和结果。",
  ).not.toMatch(receiptFields);
  const instanceGuide = read("docs/src/03-control-plane/workbench-and-config.md");
  expect(instanceGuide).toContain("depends_on: [staticCheck]");
  expect(instanceGuide).toContain("fail_fast: false");
  const childGuide = read("docs/src/02-workflow/phases-subtasks-memory.md");
  expect(childGuide).toMatch(/(?:超过|多于|大于)\s*200\s*行[^。|]*(?:full|\|)/);
  expectSemantic(
    childGuide,
    /(?:强制|必须)[^。]*full[^。]*(?:优先|不能|不得|即使)/,
    "必须走 full 的规则优先执行。",
    "必须走 full 的规则遇文件较少时可以忽略。",
  );
  expect(childGuide).toMatch(
    /(?:超过|多于|大于)\s*200\s*行[^。]*(?:五个|5\s*个)[^。]*(?:不能|不得)[^。]*targeted/,
  );
  expectSemantic(
    childGuide,
    /(?:三项|三个)[^。]*(?:同时|全部)[^。]*(?:成立|满足)/,
    "三个条件必须全部满足。",
    "三个条件只需满足一项。",
  );
  expect(childGuide).toMatch(/(?:不超过|至多|最多)\s*5\s*个手写生产文件/);
  expect(childGuide).toMatch(/(?:单份|一份|同一份)[^。|]*scope[^。|]*(?:正反|正向和反向)/);
  expect(childGuide).toMatch(/(?:局部|增量)[^。|]*低风险/);
  expect(childGuide).toContain("scope.md");
  expect(childGuide).toContain("targeted");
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

function riskDefinition(body: string, level: string) {
  const clauses = body.split(/\n|。/).filter((line) => new RegExp(`\\b${level}\\b`).test(line));
  return (
    clauses.find((line) =>
      new RegExp(`\\b${level}\\b[^。]*(?:预期|正常|自然|常见|不可逆|硬红线)`).test(line),
    ) ?? ""
  );
}

function riskProblems(body: string) {
  const rules: [string, RegExp[]][] = [
    ["L1", [/(?:预期|正常|日常)[^。]*操作/, /(?:常见|正常|频繁)[^。]*失败/]],
    ["L2", [/(?:自然|常见|通常)[^。]*误操作/]],
    [
      "L3",
      [
        /(?:真实|实际)[^。]*(?:业务|使用|操作)[^。]*(?:路径|入口)/,
        /不可逆/,
        /(?:数据损坏|损坏数据)/,
        /(?:丢失|遗失)/,
        /冻结[^。]*核心不变量/,
        /硬红线/,
      ],
    ],
  ];
  return rules
    .filter(
      ([level, conditions]) => !conditions.every((pattern) => pattern.test(riskDefinition(body, level))),
    )
    .map(([level]) => level);
}

test("A08/T07 Book defines the decision conditions for ordinary review risk levels", () => {
  expect(riskProblems(read("docs/src/02-workflow/review-and-security.md"))).toEqual([]);
  const alternate =
    "L1：日常操作和正常失败。\nL2：常见误操作。\nL3：实际业务入口上的不可逆数据损坏、丢失或违反冻结的核心不变量，属于硬红线。";
  expect(riskProblems(alternate)).toEqual([]);
  expect(riskProblems(alternate.replace("不可逆", "可恢复"))).toContain("L3");
  expect(riskProblems(alternate.replace("正常失败", ""))).toContain("L1");
  expect(riskProblems(alternate.replace("常见误操作", "理论缺陷"))).toContain("L2");
});

test("A08/T08 Book describes independent external PR triage and its installed playbook", () => {
  const review = read("docs/src/02-workflow/review-and-security.md");
  const external =
    review
      .split(/^## /m)
      .find((section) => /pr-triage/.test(section) && /references\/triage-playbook\.md/.test(section)) ?? "";
  expect(external).not.toContain("references/risk-rubric.md");
  expectSemantic(
    external,
    /(?:真实|实际)[^。]*L1[^。]*硬红线[^。]*Must-Fix/,
    "实际 L1 错误以及触及硬红线的缺陷判作 Must-Fix。",
    "实际 L1 错误以及硬红线缺陷判作 Invalid。",
  );
  expectSemantic(
    external,
    /(?:修改|修复)[^。]*(?:外发|回复)[^。]*(?:分别|独立)[^。]*(?:获准|授权|批准)/,
    "修复和回复各自独立取得授权。",
    "修复授权也自动授权回复。",
  );
  for (const concept of [
    /pr-triage/,
    /五条规则/,
    /references\/triage-playbook\.md/,
    /独立分诊/,
    /(?:严重度|严重性)[^。]*(?:标签|措辞)[^。]*(?:评论|文本|证据)/,
    /(?:真实|实际)[^。]*(?:入口|路径)[^。]*(?:频次|频率)/,
    /(?:最坏|实际)[^。]*(?:损失|后果)[^。]*(?:自愈|恢复)/,
    /(?:根治|根因)[^。]*(?:转移|转嫁|解决)/,
    /架构归属[^。]*(?:成本|副作用)/,
    /理论(?:问题|可达|风险|路径)[^。]*Won.t-Fix/,
    /Cheap-Fix/,
    /Doc-Only/,
    /Invalid/,
    /首轮[^。]*只读[^。]*(?:暂停|停等|等待|裁决)/,
    /内部[^。]*review-plan[^。]*(?:固定|限定)[^。]*Git[^。]*(?:范围|区间)[^。]*独立评审角色/,
    /(?:软熔断|软保护)[^。]*(?:近似|尽力而为|缓存)[^。]*(?:不能|不应|不足以|不得)[^。]*(?:升级|硬损失|硬计费)/,
    /(?:实际|真实)[^。]*(?:硬计费|权益|配额)[^。]*损失/,
    /(?:硬损失|跨系统)[^。]*(?:停止|不再)[^。]*(?:叠加|补丁)/,
  ])
    expect(external, concept.source).toMatch(concept);
  // Installed rules distinguish soft protection from hard promises and require independent judgments.
  const triageRule = read("core/.agents/skills/pr-triage/SKILL.md");
  expect(triageRule).toMatch(/尽力而为.*近似.*缓存出错即放行.*软熔断.*不构成硬计费/);
  expect(triageRule).toMatch(/实际硬损失时按受损承诺判断/);
  const playbook = read("core/.agents/skills/pr-triage/references/triage-playbook.md");
  expect(playbook).toMatch(/停止叠加并注明治理归属/);
  const sync = read("docs/src/03-control-plane/workbench-and-config.md");
  expectSemantic(
    sync,
    /(?:缺少|缺失)[^。]*手册[^。]*(?:同步|安装)[^。]*(?:新增|补齐|补装|补入)/,
    "缺失手册的工作台再次同步会补齐该资源。",
    "缺失手册的工作台再次同步仍不会拥有此资源。",
  );
  for (const concept of [
    /pr-triage[^。]*references\/triage-playbook\.md[^。]*SKILL\.md/,
    /managed_files[^。]*SHA-256/,
    /(?:重复|再次)[^。]*同步[^。]*(?:保留|一致|不变)[^。]*(?:内容|摘要)/,
    /forge instance show skill pr-triage --json/,
    /(?:描述|description)[^。]*(?:正文|body)[^。]*(?:路径|path)[^。]*(?:来源|source)/,
    /相对路径[^。]*(?:读取|访问|定位)[^。]*资源/,
  ])
    expect(sync, concept.source).toMatch(concept);
});

const historicalChangelogHash = "af5f2d3997c32c7e5063802d7680f9e8b2c800ecee008c62281e8ab628927298";
const sha256 = (body: string) => createHash("sha256").update(body).digest("hex");

function releaseProblems(version: string, kitVersion: string, foreword: string, changelog: string) {
  const problems: string[] = [];
  if (version !== kitVersion || foreword.split(`v${version}`).length !== 2) problems.push("version mismatch");
  const headings = changelog.match(/^## .+$/gm) ?? [];
  if (headings[0] !== `## [${version}]` || headings.filter((h) => h === `## [${version}]`).length !== 1)
    problems.push("current release heading");
  const release = changelog.indexOf("## [0.13.35]");
  const historical = changelog.indexOf("## [0.13.34]");
  if (release < 0 || historical < release || headings.filter((h) => h === "## [0.13.35]").length !== 1)
    problems.push("0.13.35 release heading");
  if (historical < 0 || sha256("# Changelog\n\n" + changelog.slice(historical)) !== historicalChangelogHash)
    problems.push("release history");
  return problems;
}

test("A09 release guard detects divergence, duplication, reordered and lost history, and permits a future synchronized version", () => {
  const changelog = read("CHANGELOG.md");
  const foreword = read("docs/src/README.md");
  const kitVersion = (Bun.TOML.parse(read("kit.toml")) as { kit: { version: string } }).kit.version;
  expect(releaseProblems(currentVersion, kitVersion, foreword, changelog)).toEqual([]);
  expect(releaseProblems(currentVersion, "0.0.0", foreword, changelog)).toContain("version mismatch");
  expect(releaseProblems(currentVersion, kitVersion, foreword, changelog + "\n## [0.13.35]\n")).toContain(
    "0.13.35 release heading",
  );
  expect(
    releaseProblems(currentVersion, kitVersion, foreword, changelog.replace("## [0.13.35]", "## [0.0.0]")),
  ).toContain("0.13.35 release heading");
  expect(
    releaseProblems(currentVersion, kitVersion, foreword, changelog.replace("## [0.13.34]", "## [0.0.0]")),
  ).toContain("release history");
  const future = "999.0.0";
  expect(
    releaseProblems(
      future,
      future,
      foreword.replace(`v${currentVersion}`, `v${future}`),
      changelog.replace("# Changelog\n", `# Changelog\n\n## [${future}]\n\n- Future release.\n`),
    ),
  ).toEqual([]);
});

test("A09/T11 release version, protected files and public documentation agree with the frozen scope", () => {
  expect(currentVersion).toMatch(/^\d+\.\d+\.\d+$/);
  expect(Bun.TOML.parse(read("kit.toml"))).toMatchObject({ kit: { version: currentVersion } });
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
  const verify = read("docs/src/02-workflow/causal-verification.md");
  const cli = read("docs/src/99-appendix/cli-and-troubleshooting.md");
  // The sequence of release entries and introduction identify the candidate version.
  expect(read("docs/src/README.md")).toContain(`v${currentVersion}`);
  expect(freeze).toMatch(
    /(?:amend[^。]*--repo|--repo[^。]*amend)[^。]*(?:重复|多次)[^。]*(?:已挂载|挂载)[^。]*仓/,
  );
  expect(freeze).toMatch(/(?:省略|不指定|未指定)[^。]*(?:全任务|整个任务)/);
  expectSemantic(
    cli,
    /(?:非法|无效)[^。]*(?:未挂载|未附加)[^。]*仓[^。]*(?:整次|整个|全部)[^。]*(?:失败|拒绝)/,
    "无效或未挂载的仓会令整个修订失败。",
    "无效或未挂载的仓只使该仓修订失败。",
  );
  const phases = read("docs/src/02-workflow/phases-subtasks-memory.md");
  expect(phases).toMatch(
    /(?:amend|修订)[^。]*(?:重冻|冻结)[^。]*(?:合法|有效)[^。]*(?:检查点|checkpoint)[^。]*前缀/,
  );
  expect(phases).toMatch(/(?:新提交|后续提交|新增提交)[^。]*(?:补齐|补足|补充)[^。]*评审覆盖/);
  const acceptance = read("docs/src/02-workflow/incremental-acceptance.md");
  expectSemantic(
    acceptance,
    /跨提交[^。]*(?:限于|仅限于|仅在)[^。]*(?:同一冻结轮|同冻结轮)/,
    "跨提交阶段继承仅在同一冻结轮内有效。",
    "跨提交阶段继承可跨越冻结轮。",
  );
  const refreeze =
    /(?:重新冻结|重冻)[^。]*仅(?:在|当)[^。]*(?:(?<!不)同 HEAD|HEAD 相同|HEAD 一致)[^。]*且[^。]*挂载[^。]*基线[^。]*清单[^。]*策略[^。]*执行[^。]*夹具[^。]*一致[^。]*允许跨冻结[^。]*继承/;
  expectSemantic(
    acceptance,
    refreeze,
    "重冻后仅当 HEAD 相同且挂载、基线、清单、策略、执行与夹具证明一致时，允许跨冻结阶段继承。",
    "重冻后仅当 HEAD 不同且挂载、基线、清单、策略、执行与夹具证明一致时，允许跨冻结阶段继承。",
  );
  expect(
    "重新冻结时，仅在不同 HEAD 且挂载、基线、变更清单、策略、执行证明与夹具等条件一致时，允许跨冻结逐阶段继承。",
  ).not.toMatch(refreeze);
  expect(
    "重新冻结时，仅在同 HEAD 且挂载、基线、变更清单、策略、执行证明等条件一致时，允许跨冻结逐阶段继承。",
  ).not.toMatch(refreeze);
  const changedHead = /(?:换 HEAD|HEAD 变化)[^。]*(?:失去|不再具备)[^。]*跨冻结[^。]*继承资格/;
  expect("换 HEAD 后仍保有这条跨冻结继承资格。").not.toMatch(changedHead);
  expectSemantic(
    acceptance,
    changedHead,
    "HEAD 变化会使候选不再具备跨冻结阶段继承资格。",
    "HEAD 变化仍具备跨冻结阶段继承资格。",
  );
  expect(verify + acceptance).toMatch(/清理[^。]*(?:不得|不应|不能)[^。]*超过[^。]*验收/);
  expectSemantic(
    verify + acceptance,
    /直接资源[^。]*(?:不得|不能|不应)[^。]*(?:派生残余|派生资源)/,
    "直接资源不应重新归类为派生残余。",
    "直接资源可以重新归类为派生残余。",
  );
  expect(cli).toMatch(/(?:省略|不指定|未指定)[^。]*(?:全任务|整个任务)[^。]*评审/);
});

test("T11 the Rex continuation release records both implementation phases and keeps the public book complete", () => {
  const changelog = read("CHANGELOG.md");
  const release = changelog.split(/^## /m).find((part) => part.startsWith("[0.13.36]\n"));
  expect(release).toBeDefined();
  expect(changelog.match(/^## \[0\.13\.36\]$/gm)).toHaveLength(1);
  for (const concept of [
    /(?:five|五)[ -]?(?:dimension|维)/i,
    /(?:specification|spec|规格)/i,
    /(?:security|安全)/i,
    /(?:relay|接力)/i,
    /(?:handoff|移交)/i,
    /(?:book|文档|手册)/i,
  ])
    expect(release).toMatch(concept);
  expect(readFileSync(join(kit, "core/AGENTS.md")).length).toBeLessThan(8000);

  const chapters: [string, RegExp[]][] = [
    [
      "02-workflow/spec-and-freeze.md",
      [
        /纵向[^。]*(?:追溯|映射)/,
        /横向[^。]*(?:对拍|对照)/,
        /技术设计[^。]*正确性[^。]*性能[^。]*兼容性[^。]*简单性/,
        /(?:共用|共享)[^。]*权限[^。]*查询逻辑/,
        /(?:不变量|状态序列)[^。]*测试/,
        /Live Contract First/i,
        /可判定/,
        /(?:四类|四种|四路)/,
        /安全[^。]*(?:左移|提前)/,
      ],
    ],
    [
      "02-workflow/phases-subtasks-memory.md",
      [
        /(?:序号|relay_seq)[^。]*(?:一次|防重|重复)/,
        /\$ready/,
        /(?:不确定|未知)[^。]*(?:禁止|不得)[^。]*(?:重发|重复)/,
      ],
    ],
    [
      "02-workflow/review-and-security.md",
      [
        /(?:同一|同源)[^。]*security-rubric/,
        /规格阶段[^。]*终检/,
        /(?:独立|终检)[^。]*(?:冻结|承诺)/,
        /(?:漂移|偏离)/,
      ],
    ],
    [
      "02-workflow/delivery-and-guard.md",
      [
        /--notify-session/,
        /(?:人工|审批)[^。]*(?:隔离|不得|不能|禁止|不会)[^。]*(?:转交|传递|授权|见证|审批|指令)/,
        /(?:不确定|不明)[^。]*(?:先|核对|核验)/,
        /(?:手工|人工)[^。]*(?:核对|恢复|启动)/,
      ],
    ],
    [
      "03-control-plane/rex.md",
      [
        /forge rex relay/,
        /forge rex handoff/,
        /--layout/,
        /--focus/,
        /(?:唯一|完整)[^。]*(?:会话|目标)/,
        /(?:前台|存活)[^。]*Codex/i,
        /(?:载荷|文本)[^。]*人工[^。]*(?:批准|审批)[^。]*撤销[^。]*豁免[^。]*拒绝[^。]*(?:不向|不得)[^。]*(?:内容|按键)/,
        /(?:不确定|不明)[^。]*(?:先|核对|核验)/,
        /(?:手工|人工)[^。]*(?:核对|恢复|启动)/,
      ],
    ],
    [
      "99-appendix/cli-and-troubleshooting.md",
      [
        /forge ledger relay/,
        /forge rex relay/,
        /forge ledger handoff/,
        /forge rex handoff/,
        /--spawn/,
        /--notify-session/,
      ],
    ],
  ];
  for (const [path, requirements] of chapters) {
    const body = read("docs/src/" + path);
    for (const requirement of requirements)
      expect(body, path + " " + requirement.source).toMatch(requirement);
  }
  for (const [path, operation] of [
    ["feature", /(?:--spawn|rex relay)/],
    ["ready", /(?:--spawn|rex relay|\$ready)/],
    ["ship", /(?:--notify-session|rex handoff)/],
  ] as const) {
    const skill = read("core/.agents/skills/" + path + "/SKILL.md");
    expect(skill).toMatch(operation);
    expect(skill).toMatch(/(?:核验|核对|确认|恢复)/);
    expect(skill).toMatch(/(?:审批|授权)/);
  }
  // Source-book checks intentionally use synthetic shape checks for personal absolute paths.
  for (const [path, body] of bookPages()) {
    expect(body, path).not.toMatch(
      /(?:\/Users\/|\/home\/)(?!(?:example|fixture|user|username)\/)[A-Za-z0-9._-]+\//,
    );
  }
});

test("T07/T08 bounded ownership probe release and standard verification reuse guidance remain documented", () => {
  const changelog = read("CHANGELOG.md");
  expect(changelog.match(/^## \[0\.13\.37\]$/gm)).toHaveLength(1);
  const release = changelog.split(/^## /m).find((part) => part.startsWith("[0.13.37]\n"))!;
  for (const requirement of [/lsof/i, /soft descriptor limit/i, /ownership/i, /stdin/i, /reuse/i])
    expect(release).toMatch(requirement);
  const verify = read("core/.agents/skills/verify/SKILL.md");
  const reuse = verify.match(/同一候选或增量小修复验[^。]*。[^。]*。/)?.[0] ?? "";
  for (const requirement of [
    /同一候选/,
    /增量小修复验/,
    /`bw-` 获批后/,
    /单阶段修复后/,
    /默认执行 `forge verify --task "\$TASK" --repo "\$REPO" --mode all`/,
    /按标准规则复用/,
    /仅操作者明确要求禁复用重跑或排查缓存失效缺陷时可传 `--no-reuse`/,
  ])
    expect(reuse).toMatch(requirement);
  expect(reuse.match(/--no-reuse/g)).toHaveLength(1);
});
