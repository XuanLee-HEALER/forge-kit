import { afterAll, beforeAll, expect, test } from "bun:test";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { sharedSessionFixture } from "../helpers/audit-shared-session-fixture";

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
