import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { sandbox } from "../helpers/sandbox";

// Match a single condition/action or material clause, and prove that changing its
// meaning in memory would break the same assertion used on the installed asset.
function verifyClause(body: string, rule: RegExp, mutations: [string, string][]) {
  expect(body).toMatch(rule);
  for (const [original, replacement] of mutations) {
    const changed = body.replace(original, replacement);
    expect(changed, original).not.toBe(body);
    expect(changed, `${original} → ${replacement}`).not.toMatch(rule);
  }
}

const completeMaterials =
  /完整模式冻结 ssot\.md、tech-spec\.md、test-spec\.md 或轻量(?:模式)?冻结 scope\.md 与生效实例安全边界，以及(?:候选)?已有(?:验证证据|实测回执)/;

test("C08 and C11 bind security gate actions and both frozen input modes in installed guidance", () => {
  const s = sandbox();
  try {
    s.fresh();
    const feature = s.read(".agents/skills/feature/SKILL.md");
    const review = s.read(".agents/skills/review/SKILL.md");
    const ship = s.read(".agents/skills/ship/SKILL.md");
    const framework = s.read(".agents/skills/review/references/spec-review-framework.md");
    const role = Bun.TOML.parse(s.read(".codex/agents/reviewer-security.toml")) as {
      developer_instructions: string;
    };
    const securityRole = role.developer_instructions;

    // C08: the activation alternatives and the absence condition must govern
    // their respective actions, including the framework's delegated gate.
    verifyClause(feature, /仅 pre_delivery 或实质声明启用，/, [
      ["或实质声明启用", "或实质声明跳过"],
      ["pre_delivery 或实质声明", "pre_delivery 且实质声明"],
    ]);
    verifyClause(feature, /none\/未配置且无实质声明直接跳过，不增加专项阅读、清单、派发或证据要求/, [
      ["无实质声明直接跳过", "无实质声明直接启用"],
      ["不增加专项阅读", "仍增加专项阅读"],
    ]);
    verifyClause(review, /生效 mode=pre_delivery 或实质任务声明即启用；/, [
      ["或实质任务声明即启用", "或实质任务声明均跳过"],
      ["pre_delivery 或实质任务声明", "pre_delivery 且实质任务声明"],
    ]);
    verifyClause(review, /未配置或 none 且无实质声明则直接跳过两阶段，无专项阅读、清单、派发或证据负担/, [
      ["无实质声明则直接跳过两阶段", "无实质声明则直接启用两阶段"],
      ["无专项阅读、清单", "增加专项阅读、清单"],
    ]);
    verifyClause(ship, /仅 pre_delivery 或实质 `## Security Boundary` 声明启用；/, [
      ["声明启用；", "声明跳过；"],
      ["pre_delivery 或实质", "pre_delivery 且实质"],
    ]);
    verifyClause(ship, /none\/未配置且无实质声明直接跳过，空标题、说明和示例不计声明/, [
      ["无实质声明直接跳过", "无实质声明直接启用"],
      ["空标题、说明和示例不计声明", "空标题、说明和示例计作声明"],
    ]);
    verifyClause(framework, /启用 review 的两阶段防护门控时，在上述五维中按同源 security-rubric\.md 对照/, [
      ["启用 review 的两阶段防护门控时", "跳过 review 的两阶段防护门控时"],
    ]);
    verifyClause(framework, /none 或未配置且无实质 SSOT 声明时跳过该专项核对/, [
      ["声明时跳过该专项核对", "声明时启用该专项核对"],
    ]);

    // C11: the dispatch instructions and the execution role must request the
    // same two frozen material sets, together with their boundary and evidence.
    // A list of filenames elsewhere in a skill cannot satisfy this clause.
    for (const guidance of [feature, review, ship, securityRole]) {
      verifyClause(guidance, completeMaterials, [
        ["完整模式冻结 ssot.md、tech-spec.md、test-spec.md", "完整模式材料任选"],
        ["冻结 ssot.md", "未冻结 ssot.md"],
        ["test-spec.md 或轻量", "或轻量"],
        ["冻结 scope.md", "未冻结 scope.md"],
        ["与生效实例安全边界", "与示例安全边界"],
        ["生效实例安全边界，以及", "生效实例安全边界，无需"],
      ]);
    }
    expect(feature).toMatch(/任务书绑定最终 base\/head、完整模式冻结/);
    expect(review).toMatch(/提供目标仓、准确 base\/head、差异范围、具体防护目标、完整模式冻结/);
    expect(ship).toMatch(/任务书含准确 base\/head、完整模式冻结/);
    verifyClause(
      securityRole,
      /读取任务书指定的目标仓、准确 base\/head、具体防护目标、差异范围、完整模式冻结/,
      [["准确 base/head", "任意 base/head"]],
    );
    verifyClause(securityRole, /目标不具体或材料缺失时返回缺口，由主线程对齐/, [
      ["材料缺失时返回缺口", "材料缺失时继续核对"],
    ]);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
