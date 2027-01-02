import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

const controller = ".codex/agents/review-controller.toml";
const securityRole = ".codex/agents/reviewer-security.toml";
const securityRubric = ".agents/skills/review/references/security-rubric.md";
const config = ".codex/config.toml";
const lockPath = ".workbench/kit-lock.json";
const modelsPath = ".workbench/models.toml";
const effectiveEffort = "覆盖默认模型或 effort 时按实际生效值登记";

function checkInstall(s: Sandbox, model: string, effort: string) {
  expect(Bun.TOML.parse(s.read(config))).toMatchObject({
    agents: { max_threads: 8, max_depth: 2 },
  });
  expect(Bun.TOML.parse(s.read(controller))).toMatchObject({
    name: "review-controller",
    model,
    model_reasoning_effort: effort,
    sandbox_mode: "read-only",
  });
  expect(Bun.TOML.parse(s.read(securityRole))).toMatchObject({
    name: "reviewer-security",
    model,
    model_reasoning_effort: effort,
    sandbox_mode: "read-only",
  });
  const managed = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8")) as {
    managed: { agent_files: string[] };
  };
  expect(managed.managed.agent_files).toContain("review-controller.toml");
  expect(managed.managed.agent_files).toContain("reviewer-security.toml");
  expect(JSON.parse(s.read(lockPath))).toMatchObject({
    kit_version: currentVersion,
    managed_files: { [controller]: digest(join(s.work, controller)) },
  });
  const agents = s.read("AGENTS.md");
  expect(Buffer.byteLength(agents)).toBeLessThan(8000);
  expect(agents).toContain("review-controller");
  const source = (path: string) => readFileSync(join(kit, "core", path), "utf8");
  const lock = JSON.parse(s.read(lockPath));
  const assets = [
    "AGENTS.md",
    controller,
    securityRole,
    securityRubric,
    ".agents/skills/feature/SKILL.md",
    ".agents/skills/review/SKILL.md",
    ".agents/skills/review/references/risk-rubric.md",
    ".agents/skills/verify/SKILL.md",
  ];
  for (const path of assets) {
    const expected = source(path)
      .replaceAll("{{WORKBENCH_NAME}}", parse(s.read(".workbench/workbench.yaml")).name)
      .replaceAll("{{DEEP_MODEL}}", model)
      .replaceAll("{{DEEP_EFFORT}}", effort)
      .replaceAll("{{REVIEW_SECURITY_MODEL}}", model)
      .replaceAll("{{REVIEW_SECURITY_EFFORT}}", effort);
    expect(s.read(path), path).toBe(expected);
    expect(lock.managed_files[path], path).toBe(digest(join(s.work, path)));
  }
  const skill = (id: string) => {
    const installed = `.agents/skills/${id}/SKILL.md`;
    const shown = JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
    expect(shown.source).toBe("core");
    expect(realpathSync(shown.value.path)).toBe(realpathSync(join(s.work, installed)));
    expect(s.read(installed)).toContain(shown.value.body.trim());
    return shown.value.body as string;
  };
  const feature = skill("feature");
  const review = skill("review");
  const verify = skill("verify");
  const rubric = s.read(".agents/skills/review/references/risk-rubric.md");
  for (const term of [
    "跨网络",
    "协议线缆",
    "持久存储",
    "未授权外部",
    "畸形",
    "同一信任边界",
    "调用方违约",
    "元编程",
    "示例宿主",
    "冻结规格",
    "Must-Fix",
    "软熔断",
    "实际损失",
    "停止叠加",
    "操作者裁决",
  ])
    expect(rubric).toContain(term);
  expect(rubric).toMatch(/跨网络[^。]*未授权外部[^。]*声明防护契约[^。]*畸形输入须验证拒绝/);
  expect(rubric).toMatch(
    /同一信任边界[^。]*调用方违约[^。]*元编程[^。]*示例宿主[^。]*冻结规格明确承担责任[^。]*真实入口及可观察损失/,
  );
  expect(rubric).toMatch(/按系统声明的信任边界[^。]*保证级别/);
  expect(rubric).toMatch(/L1、L2[^。]*功能不变量/);
  expect(rubric).toContain("convergence_stalled");
  expect(rubric).toContain("circuit_breaker.triggered");
  for (const body of [review, s.read(controller)]) {
    for (const term of [
      "dispatch_ranges",
      "standard",
      "首轮分片不绑定复核轮",
      "跨片",
      "水位",
      "blockers",
      "pending_ranges",
    ])
      expect(body).toContain(term);
  }
  expect(review).toMatch(/standard[^。]*无新跨片[^。]*基线重审[^。]*Root 直接[^。]*待审角色/);
  expect(review).toMatch(/大增量[^。]*跨片[^。]*水位重置[^。]*controller/);
  expect(s.read(controller)).toMatch(/禁止全片重扫.*批量扫描脚本.*worker/);
  for (const body of [agents, feature]) {
    for (const term of ["同模块", "中等粒度", "整批", "阻塞", "异常", "矩阵", "scanner", "analyst", "独立"])
      expect(body).toContain(term);
  }
  for (const body of [agents, verify]) {
    for (const term of [
      "日志",
      "报告",
      "回执",
      "轻量校验数据",
      "完整 Git 检出",
      "工作树",
      "target",
      "node_modules",
      "/tmp",
      "forge verify --isolated",
      "用后",
      "prune --heavy-runs",
      "--apply",
    ])
      expect(body).toContain(term);
  }
  expect(review).toContain(effectiveEffort);
  expect(readFileSync(join(kit, "docs/src/02-workflow/review-and-security.md"), "utf8")).toMatch(
    /(?:覆盖|修改|调整)[^。]*(?:默认模型|model)[^。]*effort[^。]*(?:实际生效|实际使用)[^。]*(?:登记|记录)/,
  );
  const healthy = doctor(s);
  expect(healthy).toMatchObject({ ok: true, issues: [] });
  if (process.env.FORGE_TEST_PREBUILT_CLI === "1")
    console.log(
      JSON.stringify({
        gate: "P01",
        version: lock.kit_version,
        assets: Object.fromEntries(assets.map((path) => [path, lock.managed_files[path]])),
        agentsBytes: Buffer.byteLength(agents),
        doctor: { ok: healthy.ok, issues: healthy.issues },
      }).replaceAll(s.root, "<fixture>"),
    );
}

function doctor(s: Sandbox, expectedCode = 0) {
  const result = s.run([s.forge, "doctor", s.work, "--json"]);
  expect(result.code, result.err).toBe(expectedCode);
  return JSON.parse(result.out);
}

test("R09 a clean install renders the review controller, quotas, and compact guidance", () => {
  const s = sandbox();
  try {
    const built = releaseCLI(s);
    expect(s.ok([built, "--version"]).trim()).toBe(currentVersion);
    s.ok([built, "init", s.work]);
    const { tiers } = Bun.TOML.parse(s.read(modelsPath)) as {
      tiers: { deep: { model: string; effort: string } };
    };
    expect(Bun.TOML.parse(s.read(modelsPath))).toMatchObject({ review: { roles: { security: "deep" } } });
    checkInstall(s, tiers.deep.model, tiers.deep.effort);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("R09 sync upgrades an older installation, preserves private settings, and repairs diagnosed drift", () => {
  const s = sandbox();
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    expect(JSON.parse(s.read(lockPath)).kit_version).toBe("0.7.6");
    expect(existsSync(join(s.work, controller))).toBe(false);
    expect(existsSync(join(s.work, securityRole))).toBe(false);
    expect(existsSync(join(s.work, securityRubric))).toBe(false);

    const privateFiles = {
      [modelsPath]: '[tiers.deep]\nmodel = "fixture-deep"\neffort = "high"\n',
      "AGENTS.local.md": "# Private fixture guidance\n",
      ".codex/agents/fixture-user.toml":
        'name = "fixture-user"\ndescription = "Private fixture"\ndeveloper_instructions = "Keep fixture settings"\n',
    };
    for (const [path, content] of Object.entries(privateFiles)) s.privateFile(path, content);

    const sync = [releaseCLI(s), "sync", s.work];
    s.ok(sync);
    checkInstall(s, "fixture-deep", "high");
    const configBytes = s.read(config);
    const controllerBytes = s.read(controller);
    const lock = JSON.parse(s.read(lockPath));
    s.ok(sync);
    expect(s.read(config)).toBe(configBytes);
    expect(s.read(controller)).toBe(controllerBytes);
    expect(JSON.parse(s.read(lockPath))).toEqual({ ...lock, updated_at: expect.any(String) });
    for (const [path, content] of Object.entries(privateFiles)) expect(s.read(path)).toBe(content);

    s.privateFile(
      config,
      configBytes.replace("max_threads = 8", "max_threads = 2").replace("max_depth = 2", "max_depth = 1"),
    );
    s.privateFile(controller, controllerBytes.replace('model = "fixture-deep"', 'model = "drifted"'));
    expect(doctor(s, 1).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          check: "agents",
          message: expect.stringContaining("max_threads must be 8"),
        }),
        expect.objectContaining({ check: "agents", message: expect.stringContaining("max_depth must be 2") }),
        expect.objectContaining({
          check: "models",
          message: expect.stringContaining(controller + " (drifted/high)"),
        }),
      ]),
    );
    s.privateFile(config, configBytes);
    s.privateFile(controller, controllerBytes);
    s.ok(sync);
    const reviewPath = ".agents/skills/review/SKILL.md";
    s.privateFile(reviewPath, s.read(reviewPath) + "\nDrifted fixture guidance.\n");
    expect(doctor(s, 1).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ check: "projection", message: expect.stringContaining(reviewPath) }),
      ]),
    );
    expect(s.run(sync).code).toBe(1);
    renameSync(join(s.work, reviewPath), join(s.work, ".workbench/edited-review.md"));
    s.ok(sync);
    for (const [path, content] of Object.entries(privateFiles)) expect(s.read(path)).toBe(content);
    checkInstall(s, "fixture-deep", "high");
  } finally {
    s.cleanup();
  }
}, 30_000);
