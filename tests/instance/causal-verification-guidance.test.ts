import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

test("T17 managed guidance renders causal tiers, evidence and configuration calibration within budget", () => {
  const s = sandbox();
  try {
    const candidate = releaseCLI(s);
    s.ok([candidate, "init", s.work, "--no-ui-register"]);
    const agents = s.read("AGENTS.md");
    expect(Buffer.byteLength(agents)).toBeLessThan(8_000);
    for (const id of ["verify", "review", "feature", "apply"]) {
      const path = ".agents/skills/" + id + "/SKILL.md";
      const body = s.read(path);
      expect(body).toBe(readFileSync(join(kit, "core", path), "utf8"));
      const installed = JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
      expect(installed.source).toBe("core");
      expect(body).toContain(installed.value.body.trim());
      if (id === "apply") {
        expect(body).toMatch(/核对实际脚本.*清单.*按授权/);
        for (const field of ["when_globs", "exclude_globs", "inputs", "profiles", "forbidden_paths"])
          expect(body).toContain(field);
      } else {
        expect(body).toMatch(/强制[检查门槛]+.*因果输入.*缺.*有效通过/);
        expect(body).toMatch(/Tier 0.*文档.*配置.*影响/);
        expect(body).toMatch(/Tier 1.*产品代码零差异.*测试.*夹具.*验证辅助.*轻量.*断言.*继承/);
        expect(body).toMatch(/Tier 2.*产品代码变[化更].*受影响契约/);
      }
    }
    expect(agents).toMatch(/强制门槛.*因果输入.*缺有效通过.*Tier 0.*Tier 1.*断言弱化.*Tier 2/);
    const doctor = JSON.parse(s.ok([s.forge, "doctor", ".", "--json"]));
    expect(doctor.issues.filter(({ check }: { check: string }) => check === "compact-budget")).toEqual([]);
  } finally {
    s.cleanup();
  }
}, 30_000);
