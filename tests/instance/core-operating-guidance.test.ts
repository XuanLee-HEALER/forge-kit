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
    for (const body of [feature, review]) {
      expect(body).toMatch(
        /FAT 联调、PR 更新暂停点或下轮 amend 前[^\n]*候选全角色通过[^\n]*阶段及验证见证[^\n]*建议用 `forge ledger phase checkpoint`/,
      );
      expect(body).toMatch(/多仓仅微调单仓时[^\n]*`forge ledger amend <task-id> --repo <repo>`/);
      expect(body).toMatch(/合法签收[^\n]*末端/);
      expect(body).toMatch(/(?:阶段签收可选|需要账本签收时，可)/);
      expect(body).toMatch(/最终[^\n]*任务级全量验证/);
    }
    const cleanupRules = [
      /直接创建且持有主键或句柄的顶层资源、进程[^。]*必须[^。]*公开接口[^。]*主键、句柄精确回收并核实清零/,
      /无公开删除入口的异步派生物[^；]*独占租约或唯一前缀隔离、不污染共享状态且不妨碍后续测试[^；]*回执注明非阻塞已知派生残余/,
      /直接资源不得改列派生残余/,
      /事前使用独占租约或唯一前缀/,
      /禁止为单次验收绕过业务层反查全库或全存储/,
      /清理投入不得超过验收本身[^；]*有限尝试未果即停止追加工程/,
      /直接资源未清零、共享污染、后续阻塞或隔离不明[^。]*一次汇总交操作者裁决/,
    ];
    for (const rule of cleanupRules) expect(verify).toMatch(rule);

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
    const reviewerPath = ".codex/agents/reviewer.toml";
    const reviewer = (text: string) =>
      (Bun.TOML.parse(text) as { developer_instructions: string }).developer_instructions;
    const installedReviewer = reviewer(s.read(reviewerPath));
    expect(installedReviewer).toBe(reviewer(source(reviewerPath)));

    const frameworkPath = ".agents/skills/review/references/spec-review-framework.md";
    const framework = s.read(frameworkPath);
    expect(framework).toBe(source(frameworkPath));
    expect(installedReviewer).toContain(frameworkPath);
    const freezing = feature.split("2. **冻结。**")[1].split("3. **双轨实施。**")[0];
    const testSpecification = feature.split("## 测试规格的双向核对")[1];
    const designQuestions = [
      /同一业务或状态判定[^？]*共用准备与权威推导主干？/,
      /新增逻辑[^？]*独立协作者[^？]*避免巨型闭包或中心函数[^？]*状态分支？/,
      /领域存储[^？]*所有权[^？]*绕过公开领域接口直接查询数据库或访问内部状态？/,
    ];
    const assertDesign = (guidance: string) => {
      expect(guidance).toMatch(/(?:实际入口|真实入口)[^\n]*现有代码[^\n]*设计三问/);
      for (const question of designQuestions) expect(guidance).toMatch(question);
    };
    for (const guidance of [freezing, framework]) {
      assertDesign(guidance);
      for (const question of designQuestions) {
        const mutant = guidance.replace(question, "");
        expect(() => assertDesign(mutant)).toThrow();
      }
      expect(() => assertDesign(guidance.replace("三问", ""))).toThrow();
    }

    const assertLiveContract = (guidance: string) => {
      expect(guidance).toMatch(/外部 CLI、Daemon、OS、数据库或外部 API/);
      expect(guidance).toMatch(/授权内[^\n]*只读[^\n]*真机探测/);
      expect(guidance).toMatch(/非交互真机门禁/);
      expect(guidance).toMatch(/(?:探测或实测|探测)[^\n]*缺口[^\n]*原因[^\n]*待核实契约/);
      expect(guidance).toMatch(/Mock 或编译结果不得充作真机通过证明/);
    };
    for (const guidance of [freezing, framework, verify]) assertLiveContract(guidance);
    expect(freezing).toMatch(/确认 SSOT 并授权开工[^\n]*派生技术规格前[^\n]*最小只读真机探测/);
    expect(freezing).toMatch(/真实参数[^\n]*输出或载荷结构[^\n]*退出\/响应状态[^\n]*脱敏证据位置/);
    expect(freezing).toMatch(/禁止写业务状态、读取秘密或扩大权限/);
    expect(freezing).toMatch(/共同(?:脱敏)?探测事实[^\n]*技术规格据实确定协议、输入输出与错误边界/);
    expect(freezing).toMatch(/测试规格明确真实入口的非交互真机门禁、断言与证据/);
    expect(framework).toMatch(
      /只读真机探测[^\n]*真实参数[^\n]*输出或载荷[^\n]*退出\/响应状态[^\n]*技术方案[^\n]*一致/,
    );
    expect(framework).toMatch(/公开入口非交互真机门禁、可判定断言及证据回执/);
    expect(verify).toMatch(
      /冻结技术规格的[^\n]*探测证据及测试规格的非交互真机门禁[^\n]*实际验证阶段[^\n]*真实入口、参数与输出或载荷结构/,
    );
    expect(verify).toMatch(/核对真机门禁的实测输出、退出\/响应状态和当前候选的脱敏证据位置/);
    expect(review).toContain("references/spec-review-framework.md");
    expect(review).toMatch(/编码前规格评审[^\n]*共同脱敏真机探测事实[^\n]*实际入口/);

    const combinationRules = [
      /状态机、账本、权限、计费等有状态核心及预演\/实跑、增量\/全量等双模式能力/,
      /差分对拍或(?:可重复的)?不变量\/状态序列属性测试/,
      /共同输入与状态[^\n]*可比较投影或不变量[^\n]*状态迁移与失败恢复[^\n]*关键组合边界/,
      /不适用时[^\n]*理由[^\n]*契约用例/,
    ];
    for (const rule of combinationRules) {
      expect(testSpecification).toMatch(rule);
      expect(framework).toMatch(rule);
    }
    expect(testSpecification).toMatch(/按适用性优先使用差分对拍或不变量\/状态序列属性测试/);
    expect(framework).toMatch(/优先差分对拍或可重复的不变量\/状态序列属性测试/);
    expect(framework).toMatch(/不适用时[^\n]*理由[^\n]*契约用例/);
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
