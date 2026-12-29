import { Database } from "bun:sqlite";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CORE_SKILLS } from "../../src/assets/skills";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { snapshot } from "../helpers/ledger-snapshot";
import { sandbox } from "../helpers/sandbox";
import { refusal } from "../helpers/lifecycle-fixture";
import { child, childSession, parent, parentSession, withAbsorbFixture } from "../ledger/absorb-fixture";
import {
  childSession as selectionSession,
  parentSession as owner,
  withParentFixture,
} from "../ledger/parent-fixture";

const assets = sandbox();
const skillPath = ".agents/skills/subtask/SKILL.md";
const skill = (id: string) => `.agents/skills/${id}/SKILL.md`;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(assets);
}, 30_000);
afterAll(() => assets.cleanup());

test("T09 S01 sync installs and discovers the child workflow twice with stable managed content", () => {
  const s = sandbox();
  try {
    s.ok([candidate, "init", s.work, "--no-ui-register"]);
    const sync = () => JSON.parse(s.ok([candidate, "sync", s.work, "--no-ui-register"])).lock;
    const first = sync();
    const observed = (lock: { managed_files: Record<string, string> }) =>
      Object.fromEntries(Object.keys(lock.managed_files).map((path) => [path, digest(join(s.work, path))]));
    const initialFiles = observed(first);
    expect(initialFiles).toEqual(first.managed_files);
    const second = sync();
    expect(second.managed_files).toEqual(first.managed_files);
    expect(observed(second)).toEqual(initialFiles);
    expect(CORE_SKILLS.filter((id) => id === "subtask")).toEqual(["subtask"]);

    const shown = JSON.parse(s.ok([s.forge, "instance", "show", "skill", "subtask", "--json"]));
    const release = dirname(dirname(candidate));
    expect(shown).toMatchObject({ id: "subtask", source: "core" });
    expect(s.read(skillPath)).toBe(readFileSync(join(release, "core", skillPath), "utf8"));
    expect(s.read(skillPath)).toContain(shown.value.body.trim());
    expect(shown.value.description).toMatch(/显式.*(?:要求|请求)|明确.*(?:要求|请求)/);
    expect(shown.value.description).toContain("$subtask");
    expect(readFileSync(join(release, "core", "AGENTS.md")).byteLength).toBeLessThan(8000);
    expect(JSON.parse(s.ok([s.forge, "doctor", ".", "--json"]))).toMatchObject({ ok: true, issues: [] });

    const guidance = s.read("AGENTS.md");
    const ready = s.read(skill("ready"));
    const ship = s.read(skill("ship"));
    const childBody: string = shown.value.body;
    // S01: read the managed decision table top to bottom, checking its explicit precedence and conditions.
    const step3 = childBody.match(/^3\. [\s\S]*?(?=^4\. )/m)?.[0] ?? "";
    expect(step3).toMatch(/从上到下.*强制完整模式优先/);
    const rows = step3
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("|") && line.includes("--depth"));
    expect(rows).toHaveLength(3);
    const [forced, light, fallback] = rows;
    for (const risk of [
      "计费",
      "积分",
      "权益",
      "认证",
      "授权模型",
      "并发锁",
      "跨存储事务",
      "破坏性 API",
      "数据库迁移",
      "核心状态机",
      "跨仓协调",
    ])
      expect(forced, risk).toContain(risk);
    // 201 lines in one file must go full, while 200 lines in six files can still be targeted.
    expect(forced).toMatch(/超过 200 行手写生产代码.*即便不超过 5 个文件/);
    expect(forced).toContain("操作者明确要求完整模式");
    expect(light).toMatch(/无上述强制项.*三项同时满足/);
    expect(light).toMatch(/单仓局部小增量.*不超过 200 行手写生产代码或不超过 5 个手写生产文件/);
    expect(light).toMatch(/范围局部或纯增量且不涉高风险/);
    expect(light).toMatch(/单份 `scope.md` 可明确正反验收/);
    expect(light).toMatch(/默认 `--depth targeted`.*scope.md.*light.*触发角色/);
    for (const example of ["接口加字段或统计", "单开关", "查询扩展", "文案文档", "单点修复"])
      expect(light, example).toContain(example);
    expect(fallback).toContain("不满足轻量准入");
    for (const full of [forced, fallback])
      expect(full).toMatch(
        /--depth full.*ssot.md.*独立派生.*tech-spec.md.*test-spec.md.*规格评审.*full 角色/,
      );
    expect(step3).toMatch(/建立分支及开子账前.*推荐深度和一句理由.*单行确认.*准入范围内调整/);
    expect(step3).toMatch(/不增加 CLI 规模门禁/);
    expect(step3.indexOf("推荐深度和一句理由")).toBeLessThan(step3.indexOf("forge ledger open <child-id>"));
    for (const [label, text] of [
      ["AGENTS.md", guidance],
      ["subtask body", childBody],
    ] as const) {
      expect(text, label).toMatch(/(?:显式|明确).*(?:要求|请求).*\$subtask/);
      for (const term of ["QA", "缺陷修复", "继续迭代", "原任务", "原分支"])
        expect(text, label).toContain(term);
      expect(text, label).toContain("独立会话");
    }
    for (const text of [guidance, ready, ship]) expect(text).toContain("$subtask");
    expect(guidance).toContain("models.toml");
    expect(ready).toContain("forge ledger memory");
    expect(ship).toMatch(/forge ledger memory.*forge ledger readiness.*forge ledger list/);
    expect(ship).toMatch(/HANDED_OFF.*forge ledger resume.*OPEN/);
    expect(ship).toMatch(/合入.*父分支.*冲突解决.*增量评审.*沿用该分支/);
    expect(ship).toMatch(/--repo.*--discard.*--reason/);
    expect(ship).toMatch(/证据缺口.*评审或验证.*readiness.*父任务.*自己的终点/);
    for (const text of [guidance, ready, ship, s.read(skillPath)])
      expect(text).not.toMatch(
        /\b(?:gpt-\d|o[134](?:-mini|-preview)|claude-(?:opus|sonnet|haiku|\d)|gemini-\d)/i,
      );
  } finally {
    s.cleanup();
  }
}, 30_000);

type Choice = { task_id: string; title: string; status: string; parent_task_id: string | null };
const eligible = ({ status, parent_task_id }: Choice) =>
  parent_task_id === null && (status === "OPEN" || status === "HANDED_OFF");

test(
  "T09 S02 rehearse the installed selection guide against the actual ledger, including stale numbering",
  () =>
    withParentFixture((f) => {
      const { s } = f;
      s.ok([candidate, "init", s.work, "--no-ui-register"]);
      Object.assign(f.config.extensions.verification, { required_evidence: ["fat"] });
      f.configure();
      const app = f.repo("app");
      const other = f.repo("other");
      const fresh = f.repo("fresh");
      const body = s.read(skillPath);
      expect(body).toMatch(/先用.*\$ready.*forge ledger list --json/);
      expect(body).toMatch(/parent_task_id.*null.*OPEN.*HANDED_OFF.*全部任务/);
      expect(body).toMatch(/连续编号.*任务 ID.*标题.*挂载仓.*FAT.*评审.*子任务总数.*pending_absorb/);
      expect(body).toMatch(/无候选.*\$feature.*\$bugfix.*结束/);
      expect(body).toMatch(/等操作者选择编号.*原编号对应的 ID.*重查.*无效.*失去资格.*重新列出/);
      expect(body).toMatch(
        /forge ledger memory <parent-id>.*展示.*再等待.*确认增量要求与范围.*两次输入后才建独立短分支并开子账/,
      );

      s.env.FORGE_SESSION_ID = selectionSession;
      const commands: string[][] = [];
      const read = (...args: string[]) => {
        commands.push(args);
        return s.ok([s.forge, ...args]);
      };
      // Rehearse the read-only portion of ready and record every command before each simulated reply.
      read("doctor", ".", "--json");
      read("instance", "list", "--json");
      read("git", "status");
      read("ledger", "status");
      const list = () => (JSON.parse(read("ledger", "list", "--json")) as Choice[]).filter(eligible);
      const refs = () =>
        [app, other, fresh].map((repo) => repo.git("for-each-ref", "--format=%(refname) %(objectname)"));
      expect(list()).toEqual([]);
      expect(commands.at(-1)).toEqual(["ledger", "list", "--json"]);

      const ids = Array.from({ length: 10 }, (_, i) => `work-${i}`);
      for (const id of ids) f.open(owner, id, "local", "--title", `Work item ${id}`);
      // Preserve a historical handoff independently of the PR pipeline.
      const dbPath = join(s.work, ".workbench/ledger/ledger.sqlite");
      const db = new Database(dbPath);
      try {
        db.query("UPDATE tasks SET status='HANDED_OFF' WHERE task_id=?").run(ids[9]!);
      } finally {
        db.close();
      }
      f.open(owner, "inactive");
      f.ledger(owner, "cancel", "inactive", "--reason", "Retired before selection");
      const selected = ids[0]!;
      app.git("branch", "feature/parent", app.base);
      const head = app.commit("feature/parent", "selection-fixture");
      f.ledger(
        owner,
        "attach",
        selected,
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--base",
        app.base,
        "--head",
        head,
      );
      f.completeEvidence(owner, selected, app, "feature/parent");
      f.ledger(
        owner,
        "record",
        selected,
        "--repo",
        "app",
        "--branch",
        "feature/parent",
        "--sha",
        head,
        "--kind",
        "fat",
        "--status",
        "pass",
        "--summary",
        "FAT observed on the selected version",
      );
      f.open(selectionSession, "active-child", "local", "--parent", selected);
      f.open(selectionSession, "waiting-child", "local", "--parent", selected);
      f.ledger(
        selectionSession,
        "close",
        "waiting-child",
        "--force-incomplete",
        "--reason",
        "Historical task-level work",
        "--no-archive",
      );

      const beforeChoice = { ledger: snapshot(s.work), refs: refs() };
      // An ordinary QA or follow-up resumes the existing task and branch. Selection begins after an explicit split.
      s.env.FORGE_SESSION_ID = owner;
      expect(read("ledger", "memory", selected)).toContain(`Work item ${selected}`);
      expect(app.git("branch", "--show-current")).toBe("feature/parent");
      expect({ ledger: snapshot(s.work), refs: refs() }).toEqual(beforeChoice);
      s.env.FORGE_SESSION_ID = selectionSession;
      const present = () =>
        list().map((choice, i) => {
          const memory = JSON.parse(read("ledger", "memory", choice.task_id, "--json"));
          return {
            number: i + 1,
            task_id: choice.task_id,
            title: choice.title,
            status: choice.status,
            repos: memory.repos,
            childCount: memory.children.length,
            pendingCount: memory.pending_absorb.length,
          };
        });
      const first = present();
      expect(first.map(({ number }) => number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
      expect(first.map(({ task_id }) => task_id).sort()).toEqual(ids);
      expect(first.find(({ task_id }) => task_id === ids[9])?.status).toBe("HANDED_OFF");
      expect(first.find(({ task_id }) => task_id === selected)).toMatchObject({
        title: `Work item ${selected}`,
        repos: [
          { repo: "app", fat: { status: "pass", sha: head }, reviews: [{ role: "quality", status: "pass" }] },
        ],
        childCount: 2,
        pendingCount: 1,
      });
      expect({ ledger: snapshot(s.work), refs: refs() }).toEqual(beforeChoice);
      expect(first.find(({ number }) => number === 11)).toBeUndefined();

      const stale = first.find(({ task_id }) => task_id === ids[8])!;
      f.ledger(owner, "cancel", stale.task_id, "--reason", "Became ineligible while awaiting input");
      const afterDrift = { ledger: snapshot(s.work), refs: refs() };
      const byDisplayedId = (number: number) => {
        const chosen = first.find((entry) => entry.number === number);
        if (!chosen) return null;
        const { task } = JSON.parse(read("ledger", "status", "--task", chosen.task_id, "--json"));
        return eligible(task) ? task.task_id : null;
      };
      expect(byDisplayedId(11)).toBeNull();
      expect(byDisplayedId(stale.number)).toBeNull();
      expect(commands.at(-1)).toEqual(["ledger", "status", "--task", stale.task_id, "--json"]);
      const refreshed = present();
      expect(refreshed).toHaveLength(9);
      expect(refreshed.map(({ task_id }) => task_id)).not.toContain(stale.task_id);
      const choice = refreshed.find(({ task_id }) => task_id === selected)!;
      const { task } = JSON.parse(read("ledger", "status", "--task", choice.task_id, "--json"));
      expect(eligible(task)).toBe(true);
      const brief = read("ledger", "memory", choice.task_id);
      expect(brief).toContain(`Work item ${selected}`);
      expect(brief).toContain("waiting-child");
      expect(brief).toContain("quality");
      expect(commands.at(-1)).toEqual(["ledger", "memory", selected]);
      expect({ ledger: snapshot(s.work), refs: refs() }).toEqual(afterDrift);

      // Both depth values remain valid through the installed CLI; sizing is guidance.
      for (const depth of ["targeted", "full"]) {
        const id = "depth-" + depth;
        f.s.ok([
          f.s.forge,
          "ledger",
          "open",
          id,
          "--title",
          id,
          "--parent",
          selected,
          "--endpoint",
          "local",
          "--depth",
          depth,
        ]);
        const status = JSON.parse(f.s.ok([f.s.forge, "ledger", "status", "--task", id, "--json"]));
        expect(status.task).toMatchObject({ parent_task_id: selected, verification_depth: depth });
      }
    }),
  30_000,
);

test(
  "T09 S03 C01 rehearse independent child handoff and parent-side integration",
  () =>
    withAbsorbFixture((f) => {
      f.s.ok([candidate, "init", f.s.work, "--no-ui-register"]);
      f.configure();
      const body = f.s.read(skillPath);
      expect(body).toMatch(/\$grill.*\$feature.*规格深度[\s\S]*受影响仓.*独立短分支/);
      expect(body).toMatch(/父分支、main 和默认分支/);
      expect(body).toMatch(
        /forge ledger open <child-id> --parent <parent-id>.*--endpoint <local\|push\|fat>/,
      );
      expect(body).toMatch(/forge ledger attach.*父任务未挂载.*实例支持.*会话归属.*动作授权/);
      expect(body).toMatch(/禁止再嵌套、合入主干或生产发布/);
      expect(body).toMatch(
        /独立实施和测试.*\$review.*forge verify.*--isolated.*获准的 FAT.*forge ledger close/,
      );
      expect(body).toMatch(/已有仓先合入父分支.*冲突解决提交单独增量评审.*新仓.*直接接收子分支/);
      const ship = f.s.read(skill("ship"));
      for (const guidance of [body, ship]) {
        expect(guidance).toMatch(/P0.*C_end/);
        expect(guidance).toMatch(
          /禁止[^。]*同步或合入[^。]*P0[^。]*父分支|禁止[^。]*同步或合入[^。]*父分支[^。]*P0/,
        );
        expect(guidance).toMatch(/禁止子任务合回父分支/);
        expect(guidance).toMatch(
          /父任务独占[^。]*冲突解决[^。]*语义适配[^。]*合并边复核[^。]*集成验证[^。]*ledger absorb/,
        );
      }
      expect(f.s.ok([f.s.forge, "ledger", "--help"])).not.toContain("sync-parent");

      f.task(parentSession, parent, "--endpoint", "push");
      const app = f.repo("app");
      const stable = f.repo("stable");
      const fresh = f.repo("new-service");
      const parentTip = app.startParent();
      f.attach("parent", app, app.base, parentTip);
      const stableTip = stable.startParent();
      f.attach("parent", stable, stable.base, stableTip);
      f.freeze(parentSession, parent);
      f.review("parent", app, app.base, parentTip);
      f.review("parent", stable, stable.base, stableTip);
      f.verify("parent", app, "--isolated");
      f.verify("parent", stable, "--isolated");
      const stableBefore = stable.gitState();

      // The scope reply names app and new-service. Only these two repos get short branches.
      app.startChild(parentTip);
      fresh.startChild();
      f.ledger(
        childSession,
        "open",
        child,
        "--parent",
        parent,
        "--title",
        "Scoped follow-up",
        "--endpoint",
        "push",
        "--depth",
        "targeted",
      );
      f.attach("child", app, parentTip, parentTip);
      f.attach("child", fresh, fresh.base, fresh.base);
      const state = () => ({
        ledger: snapshot(f.s.work),
        git: [app.gitState(), fresh.gitState(), stable.gitState()],
      });
      const beforeDenials = state();
      for (const [diagnostic, args] of [
        [
          /child task cannot be a parent/i,
          ["open", "grandchild", "--title", "Nested", "--parent", child, "--endpoint", "local"],
        ],
        [/endpoint/i, ["retarget", child, "--endpoint", "prod", "--reason", "Out of scope"]],
        [/reason/i, ["close", child, "--force-incomplete", "--no-archive"]],
      ] as const)
        refusal(f.call(childSession, "ledger", ...args), diagnostic);
      refusal(
        f.call(childSession, "ship", "run", "--envelope", "ft-unapproved"),
        /unknown|not found|approval/i,
      );
      expect(state()).toEqual(beforeDenials);

      expect(f.status(child)).toMatchObject({
        task: { status: "OPEN", parent_task_id: parent, endpoint: "push" },
        repos: [
          { repo: "app", branch: app.branch("child"), base_sha: parentTip },
          { repo: fresh.name, branch: fresh.branch("child"), base_sha: fresh.base },
        ],
      });
      f.freeze(childSession, child);
      const childTip = app.childCommit("shared.txt", "Child change");
      const newTip = fresh.childCommit("adjustment.txt", "New repository change");
      f.attach("child", app, parentTip, childTip);
      f.attach("child", fresh, fresh.base, newTip);
      f.review("child", app, parentTip, childTip);
      f.verify("child", app, "--isolated");
      f.review("child", fresh, fresh.base, newTip);
      f.verify("child", fresh, "--isolated");
      f.push("child", app);
      f.push("child", fresh);
      f.closeChild();
      const parentMemory = f.ledger(parentSession, "memory", parent, "--json");
      expect(parentMemory.pending_absorb).toMatchObject([{ task_id: child, pending: ["app", fresh.name] }]);

      const receive = ["ledger", "absorb", parent, "--child", child];
      const abandon = [...receive, "--discard", "--reason", "Scope superseded"];
      expect(body.replaceAll("<parent-id>", parent).replaceAll("<child-id>", child)).toContain(
        `forge ${receive.join(" ")}`,
      );
      expect(
        body
          .replaceAll("<parent-id>", parent)
          .replaceAll("<child-id>", child)
          .replace("<实际理由>", "Scope superseded"),
      ).toContain(`forge ${abandon.slice(0, -1).join(" ")} "Scope superseded"`);

      f.rejectAbsorb(/not merged|ancestor|未合/i, ["--repo", app.name]);
      const conflictingTip = app.parentCommit("shared.txt", "Parent change");
      expect(f.s.run(["git", "-C", app.dir, "merge", "--no-edit", app.branch("child")]).code).toBe(1);
      f.s.privateFile("app/shared.txt", "Parent and child changes reconciled\n");
      app.git("add", "--", "shared.txt");
      app.git("commit", "-m", "Resolve the integration conflict");
      const merged = app.head();
      expect(app.ancestor(childTip, merged)).toBe(true);
      expect(app.ancestor(conflictingTip, merged)).toBe(true);

      f.rejectAbsorb(/parent session|session|会话/i, [], childSession);
      const received = f.call(parentSession, ...receive, "--repo", app.name, "--json");
      expect(received.code, received.err + received.out).toBe(0);
      expect(JSON.parse(received.out)).toMatchObject({
        parent_id: parent,
        child_id: child,
        repos: [app.name],
        results: [{ is_new: false, new_head: merged, gaps: expect.any(Array) }],
      });
      expect(f.status().task.children).toMatchObject([
        { task_id: child, absorbed: ["app"], pending: [fresh.name] },
      ]);
      const beforeNewRefs = fresh.gitState();
      const newReceipt = f.call(parentSession, ...receive, "--repo", fresh.name);
      expect(newReceipt.code, newReceipt.err).toBe(0);
      expect(newReceipt.out).toContain(fresh.name);
      expect(f.attachment(fresh.name)).toMatchObject({ branch: fresh.branch("child"), head_sha: newTip });
      expect(fresh.gitState()).toEqual(beforeNewRefs);

      const gap = f.readiness(app.name);
      expect(gap.ready).toBe(false);
      expect(gap.missing.join("\n")).toMatch(/review|verify|verification/i);
      f.review("parent", app, conflictingTip, merged);
      f.review("parent", app, parentTip, merged);
      f.verify("parent", app, "--isolated");
      expect(f.readiness(app.name).ready).toBe(true);
      const delivered = (id: string) =>
        f.status(id).events.filter((event) => JSON.parse(event.payload_json).kind === "push");
      expect(delivered(child)).toHaveLength(2);
      expect(delivered(parent)).toEqual([]);
      refusal(f.call(parentSession, "ledger", "close", parent, "--no-archive"), /push/i);
      expect(stable.gitState()).toEqual(stableBefore);

      const superseded = "retired-child";
      f.task(childSession, superseded, "--parent", parent);
      f.ledger(
        childSession,
        "close",
        superseded,
        "--force-incomplete",
        "--reason",
        "Superseded",
        "--no-archive",
      );
      const afterIntegration = state().git;
      const discarded = f.call(
        parentSession,
        ...abandon.map((value) => (value === child ? superseded : value)),
      );
      expect(discarded.code, discarded.err + discarded.out).toBe(0);
      expect(discarded.out).toContain(superseded);
      expect(state().git).toEqual(afterIntegration);
      expect(f.ledger(parentSession, "memory", parent, "--json").pending_absorb).toEqual([]);
    }),
  50_000,
);
