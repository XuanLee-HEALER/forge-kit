import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sharedSessionFixture } from "../helpers/audit-shared-session-fixture";
import { releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

const bundles = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(bundles);
}, 45_000);
afterAll(() => bundles.cleanup());

const withInstalled = sharedSessionFixture(() => candidate);

test(
  "A05 effective feature, bugfix and review instructions name the delegated roles",
  () =>
    withInstalled((f) => {
      const body = (skill: string) => {
        const json = JSON.parse(f.s.ok([f.s.forge, "instance", "show", "skill", skill, "--json"]));
        expect(json.source).toBe("core");
        return (json.value?.body ?? json.body) as string;
      };
      expect(body("feature")).toMatch(
        /双轨实施[^\n]*\bimplementer(?![\w-])[^\n]*(?:实现|实施)[^\n]*(?:测试|用例)/,
      );
      const allowedReviews = [
        "reviewer-business",
        "reviewer-quality",
        "reviewer-simplify",
        "reviewer-comments",
      ];
      expect(body("bugfix")).toMatch(
        new RegExp("评审[^\\n]*\\b(?:" + allowedReviews.join("|") + ")(?![\\w-])"),
      );
      const review = body("review");
      for (const role of allowedReviews) {
        expect(review).toMatch(new RegExp("\\b" + role + "(?![\\w-])"));
      }
    }),
  30_000,
);

test(
  "W1/W2 the installed skills and roles describe mandatory tech stack choices and review conditions",
  () =>
    withInstalled(({ s }) => {
      const skill = JSON.parse(s.ok([s.forge, "instance", "show", "skill", "feature", "--json"]));
      const body = skill.value.body as string;
      const freeze = body.match(/^2\. .+[\s\S]+?(?=^3\. )/m)?.[0] ?? "";
      for (const required of [
        "forge instance show tech_stack <repo> --json",
        "## Tech Stack Check",
        "tech-spec.md",
        "scope.md",
        "USE",
        "N/A",
        "DEVIATE",
        "prefer",
        "forge ledger decide <task-id> --key stack:<repo>:<id> --summary",
        "amend --scope tech_spec",
      ]) {
        expect(freeze).toContain(required);
      }
      expect(freeze).toMatch(/(?:逐条|每条)/);
      expect(freeze).toMatch(/(?:优先[^\n]*prefer|prefer[^\n]*优先)/);
      expect(freeze).toMatch(/操作者[^\n]*(?:同意|批准|认可)[^\n]*(?:decide|落账)/);
      expect(freeze).toMatch(/实现中[^\n]*(?:同意|批准)[^\n]*decide[^\n]*amend --scope tech_spec[^\n]*重冻/);

      const instructions = (role: string) =>
        (Bun.TOML.parse(s.read(`.codex/agents/${role}.toml`)) as { developer_instructions: string })
          .developer_instructions;
      const specReviewer = instructions("reviewer");
      const frameworkPath = ".agents/skills/review/references/spec-review-framework.md";
      expect(specReviewer).toMatch(
        /完整模式[^\n]*\.agents\/skills\/review\/references\/spec-review-framework\.md[^\n]*执行五维规格评审/,
      );
      expect(specReviewer).toMatch(/轻量模式[^\n]*应用框架[^\n]*Tech Stack Check/);
      const design = s.read(frameworkPath).match(/^## 三、技术设计\n[\s\S]+?(?=^## 四、)/m)?.[0] ?? "";
      expect(design).toContain("Tech Stack Check");
      expect(design).toMatch(/when[^\n]*理由[^\n]*方案/);
      // A relevant scenario cannot pass as N/A, and claimed USE needs a concrete design choice.
      expect(design).toMatch(/(?:适用|涉及|命中)[^\n]*N\/A/);
      expect(design).toMatch(/USE[^\n]*(?:未|不|却)[^\n]*落实[^\n]*prefer/);
      expect(design).toMatch(/(?:N\/A|USE)[^\n]*(?:阻断|打回|Must-Fix)/);

      const implementer = instructions("implementer");
      expect(implementer).toMatch(/(?:遵守|遵循|按)[^\n]*冻结[^\n]*(?:选型|Tech Stack Check)/);
      expect(implementer).toMatch(/(?:禁止|不得)[^\n]*avoid/);

      const qualityReviewer = instructions("reviewer-quality");
      expect(qualityReviewer).toMatch(/冻结[^\n]*Tech Stack Check/);
      expect(qualityReviewer).toMatch(/(?:擅自|私自|未经批准)[^\n]*(?:偏离|替换)/);
      expect(qualityReviewer).toMatch(/avoid[^\n]*(?:L1|Must-Fix)/);
    }),
  30_000,
);

const isolatedDispatch =
  /^首次或重新派发 `scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-\*` 时，`spawn_agent` 一律显式设置 `fork_turns="none"`。用 `followup_task` 或 `send_message` 续接同一代理的既有任务。$/m;

const delegateRoles = [
  "scanner",
  "analyst",
  "implementer",
  "executor",
  "reviewer",
  "review-controller",
  "reviewer-*",
];
const bookDispatch = /(?:首次或重新派发|首次及重新派发)[^。]*上表角色[^。]*显式设置 `fork_turns="none"`/;
const bookContinuation = /(?:续接|继续)[^。]*同一代理[^。]*既有任务[^。]*`followup_task` 或 `send_message`/;

function expectBookDispatch(design: string) {
  for (const role of delegateRoles) expect(design).toContain("| `" + role + "` |");
  expect(design).toMatch(/`spawn_agent`[^。]*`fork_turns="none"`[^。]*阻止[^。]*继承父会话/);
  expect(design).toMatch(bookDispatch);
  expect(design).toMatch(bookContinuation);
}

test(
  "D01 synced guidance isolates every new dispatch and stays within the rendered budget",
  () =>
    withInstalled(({ s }) => {
      const rules = s.read("AGENTS.md");
      expect(rules).toMatch(isolatedDispatch);
      expect(Buffer.byteLength(rules, "utf8")).toBeLessThan(8_000);
      const report = JSON.parse(s.ok([s.forge, "doctor", ".", "--json"]));
      expect(report.ok).toBe(true);
      expect(report.issues.filter(({ check }: { check: string }) => check === "compact-budget")).toEqual([]);

      for (const id of ["feature", "ship", "subtask", "ready"]) {
        const shown = JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
        expect(shown.source, id).toBe("core");
        expect(shown.value.body, id).toMatch(isolatedDispatch);
        expect(s.read(`.agents/skills/${id}/SKILL.md`)).toContain(shown.value.body.trim());
        if (id === "subtask") {
          expect(shown.value.body).toMatch(
            /^4\. [^\n]*逐 repo 按有效验证环境执行 `forge verify --task <child-id> --repo <repo>`，配置为 `isolated` 时追加 `--isolated`。/m,
          );
        }
      }
      const design = readFileSync(join(kit, "docs/src/01-foundations/git-and-codex.md"), "utf8");
      expectBookDispatch(design);
    }),
  30_000,
);

test("D02 the distribution assertion rejects inherited context and dispatch disguised as a continuation", () => {
  const roles =
    "`scanner`、`analyst`、`implementer`、`executor`、`reviewer`、`review-controller`、`reviewer-*`";
  const dispatch = `首次或重新派发 ${roles} 时，` + '`spawn_agent` 一律显式设置 `fork_turns="none"`。';
  const continuation = "用 `followup_task` 或 `send_message` 续接同一代理的既有任务。";
  const valid = dispatch + continuation;
  expect(valid).toMatch(isolatedDispatch);
  for (const legacy of [
    valid.replace(' 一律显式设置 `fork_turns="none"`', ""),
    valid.replace(roles, "`executor`"),
    valid.replace("首次或重新派发", "首次派发").replace("续接同一代理的既有任务", "重新派发既有任务"),
  ]) {
    expect(legacy).not.toMatch(isolatedDispatch);
  }
});

test("D03 Book role table and dispatch guidance preserve isolated dispatch and same-agent continuation", () => {
  const equivalent = [
    "| `scanner` |",
    "| `analyst` |",
    "| `implementer` |",
    "| `executor` |",
    "| `reviewer` |",
    "| `review-controller` |",
    "| `reviewer-*` |",
    '`spawn_agent` 使用 `fork_turns="none"` 阻止新会话继承父会话。',
    '首次及重新派发上表角色均须显式设置 `fork_turns="none"`。',
    "继续同一代理的既有任务时，使用 `followup_task` 或 `send_message`。",
  ].join("\n");
  expectBookDispatch(equivalent);
  for (const invalid of [
    equivalent.replace("首次及重新派发", "首次派发"),
    equivalent.replace("显式设置", "无需设置"),
  ])
    expect(invalid).not.toMatch(bookDispatch);
  expect(equivalent.replace("同一代理", "新的代理")).not.toMatch(bookContinuation);
  expect(equivalent.replace("| `review-controller` |", "| `unknown` |")).not.toContain(
    "| `review-controller` |",
  );
});
