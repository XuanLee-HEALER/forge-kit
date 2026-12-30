import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

test("G01 installed operational and specification guidance matches the candidate's managed assets", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    s.ok([candidate, "init", s.work, "--no-ui-register"]);
    const source = (path: string) => readFileSync(join(kit, "core", path), "utf8");
    const actual = (id: string) => {
      const path = `.agents/skills/${id}/SKILL.md`;
      const shown = JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
      expect(shown.source).toBe("core");
      expect(s.read(path)).toBe(source(path));
      expect(s.read(path)).toContain(shown.value.body.trim());
      return shown.value.body as string;
    };
    const grill = actual("grill");
    const feature = actual("feature");
    const bugfix = actual("bugfix");
    const apply = actual("apply");
    const verify = actual("verify");
    const review = actual("review");
    for (const rule of [
      /可选扩展点[^\n]*harnesses/,
      /建仓及调优[^\n]*单业务文件[^\n]*单文案或配置小文件[^\n]*新增一个测试文件/,
      /单测试文件挂死[^\n]*timeout_ms/,
      /required_evidence[^\n]*优先[^\n]*共享底座/,
    ])
      expect(apply).toMatch(rule);
    for (const body of [feature, verify, review]) {
      for (const rule of [
        /脚本前先查 `forge instance show harnesses <repo> --json`/,
        /远端或浏览器脚本前[^\n]*最小真机探针[^\n]*路由、DOM、API/,
        /setup（建夹具和 lease 清单）、stage（分段执行、独立回执）、teardown（统一回收并核验）/,
        /禁止失败即全销毁的单体脚本/,
        /区分业务断言失败与脚手架自身异常[^\n]*超时、选择器和约束错误[^\n]*连续三次立即停机诊断/,
        /单文件且复用底座[^\n]*≤200 行及 201–300 行均免预审/,
        /其他自研脚手架[^\n]*>300 行或多文件新框架[^\n]*真实远端前必须通过一轮单角色轻量架构评审/,
        /底座复用、三段解耦、`forge git drift` 容忍、幂等清理、脱敏及上移为实例底座/,
        /免预审仍须探针和熔断/,
      ])
        expect(body).toMatch(rule);
    }
    expect(Buffer.byteLength(source("AGENTS.md"), "utf8")).toBeLessThan(8000);
    const agents = s.read("AGENTS.md");
    const boundary = source("AGENTS.md")
      .split("\n")
      .find((line) => line.includes("实际代码控制点"));
    expect(boundary).toBeDefined();
    expect(agents).toContain(boundary!);
    for (const body of [grill, feature]) {
      expect(body).toMatch(/ssot\.md.*只承载.*核心不变量.*稳定业务契约/);
      expect(body).toMatch(/夹具、验收登录和环境接线.*test-spec\.md/);
    }
    expect(agents).toMatch(/鉴权.*测试.*验收辅助.*环境边界.*先查实际代码控制点.*风险/);
    expect(agents).toMatch(/遵守操作者.*安全.*交付边界/);
    expect(agents).toMatch(/禁(?:止)?擅加白名单/);
    for (const body of [feature, bugfix]) {
      expect(body).toMatch(/鉴权、测试或验收辅助、环境边界.*先查实际代码控制点.*据证据判断风险/);
      expect(body).toMatch(/严格遵守操作者明确的安全与交付边界/);
      expect(body).toMatch(/禁止擅加白名单等未请求限制/);
    }
    expect(s.ok([s.forge, "verify", "--help"])).toContain("--fixture-env");
  } finally {
    s.cleanup();
  }
}, 30_000);
