import { afterAll, beforeAll, expect, test } from "bun:test";
import { sharedSessionFixture } from "../helpers/audit-shared-session-fixture";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";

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
      expect(specReviewer).toContain("Tech Stack Check");
      expect(specReviewer).toMatch(/when[^\n]*理由[^\n]*方案/);
      // A relevant scenario cannot pass as N/A, and claimed USE needs a concrete design choice.
      expect(specReviewer).toMatch(/(?:适用|涉及|命中)[^\n]*N\/A/);
      expect(specReviewer).toMatch(/USE[^\n]*(?:未|不|却)[^\n]*落实[^\n]*prefer/);
      expect(specReviewer).toMatch(/(?:N\/A|USE)[^\n]*(?:阻断|打回|Must-Fix)/);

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
