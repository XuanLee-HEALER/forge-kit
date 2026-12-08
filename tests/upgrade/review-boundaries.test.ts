import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const skills = ".agents/skills";
const grillPath = `${skills}/grill/SKILL.md`;
const rubricResource = "references/risk-rubric.md";
const rubricPath = `${skills}/review/${rubricResource}`;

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

function numberedStep(body: string, number: number) {
  return body.split(/^(?=\d+\. |## )/m).find((section) => section.startsWith(`${number}. `)) ?? "";
}

function expectDelegationGuidance(feature: string, bugfix: string) {
  expect(numberedStep(feature, 2)).toMatch(
    /首次派发[^。]*`implementer`[^。]*`reviewer`[^。]*fork_turns="none"/,
  );
  const implementation = numberedStep(feature, 3);
  expect(implementation).toMatch(/首次派发每位 `implementer`[^。]*fork_turns="none"/);
  expect(implementation).toMatch(/`implementer`[^。]*限单阶段或单轮修复/);
  expect(implementation).toMatch(/禁止[^。]*`followup_task`[^。]*长期续用/);

  const diagnosis = numberedStep(bugfix, 1);
  expect(diagnosis).toMatch(
    /首次派发[^。]*`scanner`[^。]*`analyst`[^。]*`implementer`[^。]*fork_turns="none"/,
  );
  const rotation = /跨阶段、跨天或复修超过 1 轮[^。]*须[^。]*fork_turns="none"[^。]*新开干净的 `implementer`/;
  expect(implementation, "feature implementer rotation").toMatch(rotation);
  expect(diagnosis, "bugfix implementer rotation").toMatch(rotation);
}

function expectReviewDispatchGuidance(review: string) {
  const dispatch = numberedStep(review, 2);
  const strategy =
    review
      .split("## 按实例策略派发")[1]
      ?.split("\n\n")
      .find((paragraph) => paragraph.includes("bindings[].required_review_roles")) ?? "";
  expect(dispatch).toMatch(/默认仅派发[^。]*forge ledger readiness[^。]*必需角色/);
  expect(strategy).toMatch(/forge ledger readiness[^。]*默认仅派发[^。]*required_review_roles[^。]*必需角色/);
  for (const guidance of [dispatch, strategy]) {
    expect(guidance).toMatch(/必需角色[^。]*`required_roles`[^。]*命中的 `role_triggers`/);
    expect(guidance).toMatch(
      /不默认附带 `reviewer-simplify`[^。]*仅在大型重构、性能专项或操作者要求时额外追加/,
    );
  }

  const recheck = review.split("\n\n").find((paragraph) => paragraph.startsWith("修复后先查历史")) ?? "";
  expect(recheck).toMatch(/同一冻结轮[^。]*原会话可续聊[^。]*必须优先[^。]*唤回首轮审稿人[^。]*H1\.\.H2/);
  expect(recheck).toMatch(/`followup_task`[^。]*已完成的审稿人[^。]*`send_message`[^。]*仍在审查的审稿人/);
  expect(recheck).toMatch(/禁止逐轮[^。]*`spawn_agent`[^。]*全量评审/);
  expect(recheck).toMatch(/原会话不可续聊或规格 amend 后[^。]*fork_turns="none"[^。]*全审任务基线至 HEAD/);
}

function recordHistoricalReview(s: Sandbox) {
  const repo = join(s.work, "app");
  s.privateFile("app/contract.txt", "Previous behavior\n");
  const git = (...args: string[]) =>
    s.git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args).trim();
  git("init", "-b", "feature");
  git("add", "--", "contract.txt");
  git("commit", "-m", "Baseline");
  const base = git("rev-parse", "HEAD");
  s.privateFile("app/contract.txt", "Reviewed behavior\n");
  git("commit", "-am", "Candidate");
  const head = git("rev-parse", "HEAD");
  const task = "historical-review";
  const ledger = (...args: string[]) => JSON.parse(s.ok([s.forge, "ledger", ...args]));
  ledger(
    "open",
    "--id",
    task,
    "--title",
    "Keep historical review",
    "--repo",
    "app",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--depth",
    "targeted",
    "--endpoint",
    "local",
  );
  s.privateFile(`.workbench/specs/${task}/scope.md`, "Review the archived behavior.\n");
  ledger("freeze", task);
  const report = s.privateFile(`.workbench/runs/${task}/report.md`, "The contract is verified.\n");
  ledger(
    "review-record",
    task,
    "--repo",
    "app",
    "--branch",
    "feature",
    "--base",
    base,
    "--head",
    head,
    "--role",
    "quality",
    "--status",
    "pass",
    "--summary",
    "Reviewed behavior",
    "--report",
    report,
    "--session-id",
    "historical-review-session",
  );
  const history = ledger("reviews", task);
  expect(history).toMatchObject([{ source: "subagent", role: "quality", status: "pass", head }]);
  return { ledger, task, history };
}

test("sync installs the v0.8.1 delegation and review guidance and preserves historical review", () => {
  const s = sandbox();
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe("0.7.6");
    const { ledger, task, history } = recordHistoricalReview(s);

    const candidate = releaseCLI(s);
    const release = dirname(dirname(candidate));
    const sync = () => JSON.parse(s.ok([candidate, "sync", s.work])).lock;
    const lock = sync();
    expect(lock.kit_version).toBe("0.8.1");
    expect(JSON.parse(s.read(".workbench/kit-lock.json"))).toEqual(lock);
    expect(JSON.parse(readFileSync(join(release, "package.json"), "utf8")).version).toBe(lock.kit_version);
    expect(Bun.TOML.parse(readFileSync(join(release, "kit.toml"), "utf8"))).toMatchObject({
      kit: { version: lock.kit_version },
    });

    const specSkills = ["grill", "feature", "bugfix"];
    const skillIds = [...specSkills, "review"];
    for (const path of [...skillIds.map((id) => `${skills}/${id}/SKILL.md`), rubricPath]) {
      const source = readFileSync(join(release, "core", path), "utf8");
      const projected = s.read(path);
      expect(projected, path).toBe(source);
      expect(lock.managed_files[path], path).toBe(digest(join(s.work, path)));
    }
    for (const path of Object.keys(lock.managed_files)) {
      if (path.startsWith(`${skills}/`)) expect(containsPrivateName(s.read(path)), path).toBe(false);
    }

    const showSkill = (id: string) => {
      const path = `${skills}/${id}/SKILL.md`;
      const { source, value } = JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
      expect(source).toBe("core");
      expect(s.read(path)).toContain(value.body.trim());
      expect(digest(value.path)).toBe(lock.managed_files[path]);
      return value as { body: string; path: string };
    };
    const { body: feature } = showSkill("feature");
    const { body: bugfix } = showSkill("bugfix");
    for (const body of [showSkill("grill").body, feature, bugfix]) {
      expect(body).toMatch(/ssot\.md.*scope\.md.*Assumptions & Missing Inputs/);
      expect(body).toMatch(/NONE.*CONFIRMED.*OPEN.*操作者.*冻结/);
    }
    expectDelegationGuidance(feature, bugfix);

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
      /review-record.*--status blocked --risk L1\|L2\|L3/,
      /同任务、仓、分支和冻结轮.*最近一次 pass.*至少两条有效 blocked.*最新一条为 L3/,
      /circuit_breaker\.triggered: true.*立即停止自动续修/,
      /触发前提.*实际损失.*复杂度.*接受边界.*后果/,
      /操作者.*决定续修或接受.*forge ledger waiver create.*--review.*--reason.*--revisit/,
      /主会话单行.*批准 rw-/,
    ])
      expect(stop).toMatch(rule);
    expect(rubric).toMatch(/## 实质红线[\s\S]*Must-Fix.*实质红线（含 L3）/);
    expect(rubric).toMatch(/L1 是.*L2 是.*L3 是/);

    const { body: review, path: reviewPath } = showSkill("review");
    expectReviewDispatchGuidance(review);
    expect(review).toContain(`](${rubricResource})`);
    expect(digest(join(dirname(reviewPath), rubricResource))).toBe(lock.managed_files[rubricPath]);
    const unblock =
      review.split("\n\n").find((paragraph) => paragraph.includes("circuit_breaker.triggered")) ?? "";
    for (const rule of [
      /停止自动续修.*操作者.*继续修复或接受/,
      /forge ledger waiver create.*--review.*--reason.*--revisit/,
      /主会话单行.*批准 rw-.*approve rw-/,
      /精确 HEAD 和冻结轮.*无需重冻或重审/,
      /改变冻结承诺.*amend/,
    ])
      expect(unblock).toMatch(rule);
    expect(review).toMatch(/--status blocked --risk L1\|L2\|L3.*pass 和 incomplete.*省略/);
    expect(review).toMatch(/规格 amend 后.*新(?:开)?会话.*全审任务基线至 HEAD/);

    const repeatedLock = sync();
    expect(repeatedLock.kit_version).toBe(lock.kit_version);
    expect(repeatedLock.managed_files).toEqual(lock.managed_files);
    expect(JSON.parse(s.ok([s.forge, "doctor", s.work, "--json"]))).toMatchObject({ ok: true, issues: [] });
    expect(ledger("reviews", task)).toEqual(history);
    ledger("verify", "--task", task);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
