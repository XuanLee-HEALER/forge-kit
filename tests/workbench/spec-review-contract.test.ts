import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { sandbox } from "../helpers/sandbox";

const reviewDir = ".agents/skills/review/references";
const frameworkPath = `${reviewDir}/spec-review-framework.md`;
const rubricPath = `${reviewDir}/security-rubric.md`;

// Rules are verified in the actual installed documents, with bounded paragraphs or sections
// so that unrelated mentions elsewhere cannot satisfy the contract.
function contains(body: string, rules: RegExp[]) {
  for (const rule of rules) expect(body, rule.source).toMatch(rule);
}

function section(body: string, heading: RegExp) {
  const result = body
    .split(/^## /m)
    .slice(1)
    .find((part) => heading.test(part.split("\n")[0]!));
  expect(result, heading.source).toBeDefined();
  return result!;
}

function role(body: string, name: string) {
  const parsed = Bun.TOML.parse(body) as { developer_instructions: string };
  expect(parsed).toMatchObject({ name, sandbox_mode: "read-only" });
  return parsed.developer_instructions;
}

test("C02-C12 installed agents and skills share the specification and delivery contracts", () => {
  const s = sandbox();
  try {
    s.fresh();
    const framework = s.read(frameworkPath);
    const rubric = s.read(rubricPath);
    const feature = s.read(".agents/skills/feature/SKILL.md");
    const review = s.read(".agents/skills/review/SKILL.md");
    const ship = s.read(".agents/skills/ship/SKILL.md");
    const reviewer = role(s.read(".codex/agents/reviewer.toml"), "reviewer");
    const securityRole = role(s.read(".codex/agents/reviewer-security.toml"), "reviewer-security");
    expect(reviewer).toContain(frameworkPath);
    expect(reviewer).toContain(`${reviewDir}/risk-rubric.md`);
    expect(reviewer).toMatch(/自举[^\n]*任务书[^\n]*候选/);
    expect(review).toContain("references/spec-review-framework.md");
    expect(feature).toContain("spec-review-framework.md");
    contains(feature, [
      /CONFIRMED:[^\n]*不代表确认[^\n]*SPEC_CONFIRMED[^\n]*禁止派发/,
      /SPEC_CONFIRMED[^\n]*两个无共享历史[^\n]*互不读取对方产物[^\n]*reviewer[^\n]*同读三份规格/,
      /fork_turns="none"/,
    ]);
    contains(review, [
      /独立 reviewer[^\n]*同读 SSOT[^\n]*tech-spec\.md[^\n]*test-spec\.md/,
      /fork_turns="none"/,
      /互盲[^\n]*按归属回传/,
    ]);

    // Five dimensions must each carry their own criterion, not just a heading label.
    const dimensions = framework
      .split(/^## /m)
      .slice(1)
      .filter((part) => /^[一二三四五][、.]/.test(part.split("\n")[0]!));
    expect(dimensions).toHaveLength(5);
    contains(dimensions[0]!, [
      /逐条[^\n]*SSOT[^\n]*INV-\*[^\n]*适用[^\n]*L1[^\n]*恢复[^\n]*两份派生规格/,
      /(?:遗漏|漏掉)/,
      /(?:扩写|扩展)/,
      /(?:共同|同时)[^\n]*(?:偏离|遗漏)/,
    ]);
    contains(dimensions[1]!, [
      /两份派生规格[^\n]*接口[^\n]*错误[^\n]*状态[^\n]*并发[^\n]*幂等[^\n]*环境/,
      /SSOT[^\n]*答案[^\n]*修订[^\n]*派生规格/,
      /(?:歧义|多种)[^\n]*(?:操作者|裁决)/,
    ]);
    contains(dimensions[2]!, [
      /正确性[^\n]*性能[^\n]*兼容性[^\n]*简单性/,
      /权威推导/,
      /独立协作者/,
      /存储[^\n]*所有权/,
      /## Tech Stack Check/,
      /USE[^\n]*N\/A[^\n]*DEVIATE/,
      /适用却标 N\/A[^\n]*未落实 prefer[^\n]*阻断/,
      /avoid[^\n]*事前[^\n]*批准[^\n]*落账[^\n]*阻断/,
      /Live Contract First/,
      /只读[^\n]*探测/,
      /真实参数/,
      /证据位置/,
    ]);
    contains(dimensions[3]!, [
      /INV-\*/,
      /正例[^\n]*反例/,
      /主路径/,
      /L1[^\n]*恢复/,
      /红线/,
      /兼容/,
      /区分/,
      /共同输入/,
      /投影/,
      /迁移[^\n]*恢复/,
      /组合边界/,
      /历史混跑/,
      /非交互[^\n]*真机/,
      /Mock[^\n]*编译/,
    ]);
    contains(dimensions[4]!, [
      /tech-spec/,
      /test-spec/,
      /SSOT[^\n]*(?:裁决|回源)/,
      /缺证|不可判定/,
      /(?:定位|位置)[^\n]*(?:前提|触发)[^\n]*后果[^\n]*(?:改法|修订)/,
      /关键缺证[^\n]*incomplete[^\n]*补证[^\n]*复核/,
      /歧义[^\n]*阻断[^\n]*关键缺证[^\n]*(?:不得|不能)[^\n]*冻结/,
      /SSOT 修改[^\n]*(?:重新|再次)[^\n]*确认/,
      /两份派生规格通过[^\n]*SSOT 承诺及风险边界一致[^\n]*自动冻结/,
      /作者或评审报告[^\n]*不能替代人工审批/,
    ]);

    // C08: both activation alternatives and the absence/empty/example countercases.
    for (const guidance of [feature, review, ship]) {
      contains(guidance, [
        /pre_delivery[^\n]*(?:或|OR)[^\n]*实质[^\n]*(?:声明|Security Boundary)/i,
        /(?:none[^\n]*未配置|未配置[^\n]*none)[^\n]*(?:跳过|不启用)/,
        /(?:空标题|空章节)[^\n]*(?:示例|说明)/,
        /(?:目标不清|无具体核对目标|目标不明确|缺具体核对目标|无具体目标)[^\n]*对齐/,
      ]);
    }
    expect(review).toMatch(/直接跳过两阶段[^\n]*无专项阅读、清单、派发或证据负担/);
    expect(review).toContain("references/security-rubric.md");
    expect(feature).toContain(rubricPath);
    expect(ship).toContain(rubricPath);
    contains(feature, [
      /技术作者[^\n]*威胁[^\n]*资产[^\n]*边界[^\n]*排除项[^\n]*控制点[^\n]*测试作者独立[^\n]*反例[^\n]*证据要求/,
      /规格 reviewer[^\n]*同一标尺[^\n]*威胁[^\n]*控制点[^\n]*反例[^\n]*分流/,
      /开发循环[^\n]*不得派发[^\n]*reviewer-security[^\n]*不增加[^\n]*business[^\n]*quality[^\n]*simplify[^\n]*comments/,
    ]);
    expect(securityRole).toContain(rubricPath);
    contains(framework, [/security-rubric\.md/, /(?:控制点|控制位置)/, /反例/, /威胁/, /证据/]);
    const groups = [...rubric.matchAll(/^\|\s*([^|]+?)\s*\|\s*(.+?)\s*\|$/gm)].slice(2);
    expect(groups.map((match) => match[1])).toEqual([
      "输入与注入防护",
      "认证授权与多租户对象隔离",
      "出站请求与反序列化",
      "文件与路径",
      "凭据与机密隔离",
    ]);
    for (const group of groups) contains(group[2]!, [/责任/, /证据/]);
    contains(rubric, [
      /每组[^\n]*适用[^\n]*N\/A/,
      /(?:Agent|工具)[^\n]*OWASP Agentic Top 10/,
      /只读[^\n]*防护契约/,
      /禁止[^\n]*漏洞[^\n]*利用路径[^\n]*攻击性测试[^\n]*外部扫描/,
      /证据不足[^\n]*缺口/,
    ]);

    const finalReview = section(review, /独立交付前防护核对|独立防护核对/);
    for (const guidance of [feature, finalReview, ship]) {
      contains(guidance, [
        /常规评审[^\n]*验证[^\n]*收敛[^\n]*(?:一次|稳定)/,
        /SEC-01[^\n]*(?:编号|清单)/,
        /(?:操作者|人工)[^\n]*裁决/,
        /forge ledger decide[^\n]*--key security:<编号>[^\n]*(?:理由|报告指向)/,
        /修复[^\n]*(?:常规评审|常规证据)[^\n]*验证/,
        /(?:不|不得)[^\n]*(?:登记|记)[^\n]*blocked[^\n]*熔断[^\n]*rw-/,
        /(?:不能|不得)[^\n]*替代常规评审[^\n]*(?:阻断|解阻)/,
        /(?:缺|尚未)[^\n]*裁决[^\n]*(?:停|待决)/,
      ]);
    }
    expect(review).toMatch(/开发循环[^\n]*禁止派发[^\n]*reviewer-security/);
    contains(finalReview, [
      /ssot\.md[^\n]*tech-spec\.md[^\n]*test-spec\.md/,
      /scope\.md/,
      /base\/head/,
      /已有[^\n]*证据/,
      /(?:新入口|新增入口)/,
      /(?:绕过|绕开)[^\n]*控制|控制[^\n]*绕过/,
      /未声明[^\n]*暴露/,
    ]);
    contains(securityRole, [
      /base\/head/,
      /控制点[^\n]*(?:落点|实现)|控制责任/,
      /反例[^\n]*(?:实测|回执)/,
      /证据不足[^\n]*缺口/,
    ]);
    expect(ship).toMatch(/feature[^\n]*已[^\n]*(?:完成|执行)[^\n]*(?:回执|裁决)/);
    contains(finalReview, [
      /仅在[^\n]*常规评审[^\n]*验证[^\n]*收敛[^\n]*候选 SHA 稳定[^\n]*一次/,
      /修复循环不自动重派[^\n]*原核对 SHA[^\n]*新候选/,
    ]);
    expect(reviewer).toMatch(/轻量模式[^\n]*scope\.md[^\n]*Tech Stack Check[^\n]*验证设计/);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
