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
