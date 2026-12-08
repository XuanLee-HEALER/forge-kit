import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

const skills = ".agents/skills";
const grillPath = `${skills}/grill/SKILL.md`;
const reviewPath = `${skills}/review/SKILL.md`;
const rubricPath = `${skills}/review/references/risk-rubric.md`;

// SHA-256 by token length keeps the excluded private names out of tracked fixtures.
const privateNameDigests = new Map([
  [4, ["f78ea752822b648940d5137187d3093feba05902b2fa1b7a099ff176c88810bb"]],
  [
    6,
    [
      "a457e8f04aa796dc50770f109d184aaa9b389b8429eda73d49bd7dfdb199aa9c",
      "3d47e9b32f552de7e76ebff825be59175be6690937188ca085f4223252240023",
      "da3a456ba70b340ad4038f5748ed4b17f832208abfec2d454ea1f9f4b6985ceb",
    ],
  ],
  [7, ["3d8f22b29d3abea553bb158516f00938359a9cf0d42545c92e089c799dced7d9"]],
  [16, ["76ab20791a0d9fe0da9ab24f3d23b7ebafd57c3708c6dd17727de94a191d2773"]],
]);

function containsPrivateName(body: string) {
  for (const [word] of body.toLowerCase().matchAll(/[a-z-]+/g)) {
    for (const [length, excluded] of privateNameDigests) {
      for (let index = 0; index + length <= word.length; index++) {
        const hash = Bun.CryptoHasher.hash("sha256", word.slice(index, index + length), "hex");
        if (excluded.includes(hash)) return true;
      }
    }
  }
  return false;
}

test("sync projects the conflict and review stopping rules from core", () => {
  const s = sandbox();
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    const candidate = releaseCLI(s);
    const { lock } = JSON.parse(s.ok([candidate, "sync", s.work]));
    expect(lock.kit_version).toBe("0.7.13");

    for (const path of [grillPath, reviewPath, rubricPath]) {
      const source = readFileSync(join(kit, "core", path), "utf8");
      const projected = s.read(path);
      expect(projected, path).toBe(source);
      expect(lock.managed_files[path], path).toBe(digest(join(s.work, path)));
      expect(containsPrivateName(projected), path).toBe(false);
    }

    const conflict = s.read(grillPath).match(/^1\. .*/m)?.[0] ?? "";
    for (const rule of [
      /规则前提与举例.*多条新要求.*新要求与既有约束或展示逻辑.*直接冲突/,
      /双方.*各自后果/,
      /禁止.*折中.*按字面选边.*另造概念/,
      /操作者.*新输入.*裁决.*才.*落盘或开工/,
      /旧测试.*仅.*现状.*不得.*缩小产品范围/,
    ])
      expect(conflict).toMatch(rule);

    const rubric = s.read(rubricPath);
    const rubricParagraphs = rubric.split("\n\n");
    const generalStop = rubricParagraphs.find((paragraph) => paragraph.includes("停止叠加")) ?? "";
    expect(generalStop).toMatch(/局部补丁.*新机制.*复杂度.*邻近回归.*停止叠加/);
    expect(generalStop).toMatch(/冻结承诺.*forge ledger amend/);
    const stop = rubricParagraphs.find((paragraph) => paragraph.includes("停止自动续修")) ?? "";
    for (const rule of [
      /同一任务.*第\s*2\s*轮及以上.*返工/,
      /仅余\s*L3.*极端并发或交错反例.*或上轮\s*L3.*直接引发相邻\s*L3.*回归/,
      /即使命中.*红线.*立即停止自动续修/,
      /触发前提.*实际损失.*复杂度.*接受边界.*后果/,
      /操作者.*决定续修或接受.*forge ledger decide/,
      /变更冻结承诺.*(?:forge ledger amend|按上文流程)/,
    ])
      expect(stop).toMatch(rule);

    const review = s.read(reviewPath);
    const unblock = review.split("\n\n").find((paragraph) => paragraph.includes("熔断")) ?? "";
    for (const rule of [
      /熔断.*blocked.*无须.*续修到.*pass/,
      /操作者.*(?:明确接受|接受.*明确确认).*forge ledger decide/,
      /边界回写规格.*原审稿人.*新边界.*复核.*方可解除/,
    ])
      expect(unblock).toMatch(rule);
    expect(review).toMatch(/规格 amend 后.*新(?:开)?会话.*全审任务基线至 HEAD/);
  } finally {
    s.cleanup();
  }
}, 30_000);
