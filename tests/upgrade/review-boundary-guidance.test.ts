import { expect, test } from "bun:test";
import { join } from "node:path";
import { currentVersion } from "../helpers/current-version";
import { historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

function checkReviewBoundaryGuidance(s: Sandbox) {
  expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe(currentVersion);
  const rubric = s.read(".agents/skills/review/references/risk-rubric.md");
  expect(rubric).toContain("文档");
  expect(rubric).toMatch(
    /同一信任边界[^。]*调用方违约[^。]*元编程[^。]*示例宿主[^。]*除冻结规格[^。]*澄清契约或文档[^。]*红线 Must-Fix/,
  );
}

test("a clean installation preserves the review boundary disposition", () => {
  const s = sandbox();
  try {
    s.ok([releaseCLI(s), "init", s.work]);
    checkReviewBoundaryGuidance(s);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("an upgraded installation preserves the review boundary disposition", () => {
  const s = sandbox();
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe("0.7.6");
    s.ok([releaseCLI(s), "sync", s.work]);
    checkReviewBoundaryGuidance(s);
  } finally {
    s.cleanup();
  }
}, 30_000);
