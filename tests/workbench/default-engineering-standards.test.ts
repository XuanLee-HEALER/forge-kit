import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

const reference = ".agents/skills/feature/references/default-engineering-standards.md";
const configPath = ".workbench/workbench.yaml";

test("sync installs the default engineering reference and gives target repository conventions precedence", () => {
  const s = sandbox();
  try {
    const source = releaseCLI(s);
    const manifest = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8")) as {
      managed: { copied_files: string[] };
    };
    expect(manifest.managed.copied_files).toContain(reference);
    s.ok([source, "init", s.work]);
    const sync = () => JSON.parse(s.ok([source, "sync", s.work]));
    const initialLock = JSON.parse(s.read(".workbench/kit-lock.json"));
    const defaults = sync();
    const projectedPath = join(s.work, reference);
    const baseline = s.read(reference);
    const sourceReference = readFileSync(join(kit, "core", reference), "utf8");
    expect(defaults.lock.managed_files[reference]).toBe(digest(projectedPath));
    expect(baseline).toBe(sourceReference);
    const count = baseline.split("## Baseline Conventions")[1].trim().split("\n").length;
    expect(count).toBeGreaterThanOrEqual(30);
    expect(count).toBeLessThanOrEqual(50);
    const preface = baseline.split(/^## /m, 1)[0];
    for (const authority of [/formatter/i, /linter/i, /仓卡|repo(?:sitory)? card/i, /AGENTS\.local\.md/]) {
      expect(preface).toMatch(authority);
    }
    expect(preface).toMatch(/优先|takes? precedence/i);
    expect(preface).toMatch(/尚未规定|未规定|absent|when .*no/i);
    for (const rule of [
      /lint/i,
      /verify/i,
      /pre-commit/i,
      /120.*150/,
      /子目录|subdirector/i,
      /业务域|domain/i,
      /版本号|version/i,
      /日期|date/i,
      /工单号|ticket/i,
      /tests\/upgrade\//,
      /错误构造|error construction/i,
      /--help/,
      /退出 0|exit(?:s)? 0/i,
      /副作用|side effects/i,
    ])
      expect(baseline).toMatch(rule);

    const feature = s.read(".agents/skills/feature/SKILL.md");
    expect(feature).toContain("references/default-engineering-standards.md");
    const rolePaths = [".codex/agents/implementer.toml", ".codex/agents/reviewer-quality.toml"];
    for (const path of rolePaths) {
      const role = s.read(path);
      const instructions = (Bun.TOML.parse(role) as { developer_instructions: string })
        .developer_instructions;
      const pointer = instructions.split("\n").find((line) => line.includes(reference));
      expect(pointer).toBeDefined();
      expect(pointer).toMatch(/forge instance show engineering <repo> --json.*default/);
      expect(pointer).toMatch(/无命令环境/);
      expect(pointer).toMatch(/不变量.*必须|必须.*不变量/);
      expect(pointer).toMatch(/直接偏离.*无需 decide 或 amend/);
      if (path.includes("reviewer-quality")) {
        expect(pointer).toMatch(/risk-rubric\.md.*损失.*Must-Fix/);
        expect(pointer).toMatch(/非阻断建议或 Cheap-Fix.*不登记 blocked.*不触发熔断/);
      }
    }
    expect(feature).toMatch(/forge instance show engineering <repo> --json.*default/);
    expect(feature).toMatch(/无命令环境.*default-engineering-standards/);
    expect(feature).toMatch(/不变量必须满足.*实际损失.*Must-Fix/);
    expect(feature).toMatch(
      /直接偏离.*无需 decide 或 amend.*非阻断建议或 Cheap-Fix.*不登记 blocked.*不触发熔断/,
    );
    expect(s.read("AGENTS.md")).toMatch(/forge instance show engineering <repo> --json/);
    expect(s.read("AGENTS.md")).toMatch(/不变量必守.*偏好.*不单独阻断/);
    expect(s.read(".agents/skills/apply/SKILL.md")).toMatch(/未规定.*default-engineering-standards/);

    const managedPaths = [
      "AGENTS.md",
      ".agents/skills/feature/SKILL.md",
      ".agents/skills/review/SKILL.md",
      ".agents/skills/verify/SKILL.md",
      reference,
      ".codex/agents/reviewer.toml",
      ...rolePaths,
    ];
    const stableLock = (lock: { kit_version: string; managed_files: Record<string, string> }) => ({
      kit_version: lock.kit_version,
      managed_files: lock.managed_files,
    });
    for (const path of managedPaths) {
      expect(defaults.lock.managed_files[path]).toBe(digest(join(s.work, path)));
      if (path.endsWith(".toml")) {
        const installed = Bun.TOML.parse(s.read(path)) as {
          developer_instructions: string;
          model: string;
          model_reasoning_effort: string;
        };
        const source = Bun.TOML.parse(readFileSync(join(kit, "core", path), "utf8")) as {
          developer_instructions: string;
        };
        expect(installed.developer_instructions).toBe(source.developer_instructions);
        expect(installed.model).toMatch(/^[a-z0-9.-]+$/);
        expect(installed.model_reasoning_effort).toMatch(/^(low|medium|high|xhigh)$/);
      } else if (path !== "AGENTS.md")
        expect(s.read(path)).toBe(readFileSync(join(kit, "core", path), "utf8"));
      else
        expect(s.read(path).split("\n").slice(1).join("\n")).toBe(
          readFileSync(join(kit, "core", path), "utf8")
            .split("\n")
            .slice(1)
            .join("\n"),
        );
    }
    expect(stableLock(initialLock)).toEqual(stableLock(defaults.lock));
    expect(stableLock(sync().lock)).toEqual(stableLock(defaults.lock));

    const config = parse(s.read(configPath));
    config.repos = ["application"];
    s.privateFile(configPath, stringify(config));
    const localConventions = {
      "application/.prettierrc.json": '{"useTabs":true}\n',
      "application/AGENTS.local.md":
        "# Local engineering rules\n\nUse tabs and keep checks in the project test runner.\n",
      ".workbench/repos/application.md":
        "# Application\n\nUse the formatter and test layout already configured in this repository.\n",
    };
    for (const [path, text] of Object.entries(localConventions)) s.privateFile(path, text);
    const configured = sync();
    expect(configured.lock.managed_files[reference]).toBe(defaults.lock.managed_files[reference]);
    expect(s.read(reference)).toBe(baseline);
    for (const [path, text] of Object.entries(localConventions)) {
      expect(s.read(path)).toBe(text);
      expect(configured.lock.managed_files).not.toHaveProperty(path);
    }
    expect(stableLock(sync().lock)).toEqual(stableLock(configured.lock));
    expect(JSON.parse(s.ok([s.forge, "doctor", ".", "--json"])).ok).toBe(true);
  } finally {
    s.cleanup();
  }
}, 60_000);

test("C10 instance template and review documentation describe the same rule contract", () => {
  const template = readFileSync(join(kit, "templates/workbench.yaml"), "utf8");
  expect(template).toMatch(
    /engineering:[\s\S]*invariants:[\s\S]*preferences:[\s\S]*disabled: true[\s\S]*repos:[\s\S]*disabled: false/,
  );
  const instance = readFileSync(join(kit, "docs/src/03-control-plane/workbench-and-config.md"), "utf8");
  const engineering = instance;
  for (const rule of [
    /Engineering Invariants[\s\S]*Implementation Preferences[\s\S]*Baseline Conventions/,
    /(?:内置|默认)[^。]*(?:全局)[^。]*(?:仓级|各仓|仓库)/,
    /不变量[^。]*(?:仅|只)[^。]*追加[^。]*(?:禁止|不得|不能)[^。]*disabled[^。]*(?:内置 ID|重复 ID)[^。]*(?:覆盖|重用)/,
    /disabled: true[^。]*(?:关闭|禁用)[^。]*(?:保留|不删除)[^。]*原文/,
    /disabled: false[^。]*(?:恢复|重新启用)[^。]*(?:原文|原规则)/,
    /默认范围[^。]*(?:验证|校验)[^。]*(?:整个|完整)[^。]*扩展/,
    /不变量与冻结规格[^。]*优先/,
    /(?:语境|上下文|语言惯例)[^。]*(?:偏离|调整)/,
    /Tech Stack Check[^。]*(?:偏离[^。]*审批|审批[^。]*偏离)/,
  ])
    expect(engineering).toMatch(rule);
  const review = readFileSync(join(kit, "docs/src/02-workflow/review-and-security.md"), "utf8");
  const guidance = review;
  const risk = review.split(/^## /m).find((section) => section.includes("risk-rubric.md")) ?? "";
  const assessment =
    /(?=[\s\S]*(?:真实|合法|实际)入口)(?=[\s\S]*(?:频次|频率))(?=[\s\S]*信任边界)(?=[\s\S]*(?:实际|可观察)损失)[\s\S]*risk-rubric\.md/;
  const blocking = /Must-Fix[^。]*(?:阻断|登记\s*`?blocked)/;
  for (const rule of [
    /implementer.*实施前.*质量评审者评审时/,
    /forge instance show engineering <repo> --json[\s\S]*默认范围用 default/,
    /无命令环境[\s\S]*default-engineering-standards/,
    /不变量必须满足/,
    /(?:偏离|调整)[^。]*无需[^。]*decide[^。]*amend/,
    /非阻断建议[^。]*Cheap-Fix[^。]*不登记 blocked[^。]*不计(?:入)?熔断/,
    /关闭的?偏好不作为(?:审查|评审)规则/,
  ])
    expect(guidance).toMatch(rule);
  // Missing either decision criterion in the book must fail even when the role template is intact.
  expect(risk).toMatch(assessment);
  expect(risk).toMatch(blocking);
  const alternative = "按 risk-rubric.md 判定实际入口出现的频率、信任边界与实际损失。Must-Fix 必须阻断。";
  expect(alternative).toMatch(assessment);
  expect(alternative).toMatch(blocking);
  expect(alternative.replace("信任边界", "")).not.toMatch(assessment);
  expect(alternative.replace("实际损失", "")).not.toMatch(assessment);
  expect(alternative.replace("必须阻断", "可继续")).not.toMatch(blocking);
  const qualityRole = readFileSync(join(kit, "core/.codex/agents/reviewer-quality.toml"), "utf8");
  expect(qualityRole).toMatch(/不变量必须满足.*risk-rubric.*信任边界.*损失.*Must-Fix 须阻断/);
});
