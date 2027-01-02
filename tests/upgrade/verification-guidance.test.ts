import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit, sandbox } from "../helpers/sandbox";

const read = (path: string) => readFileSync(join(kit, path), "utf8");
const agents = "core/AGENTS.md";
const skill = (id: string) => "core/.agents/skills/" + id + "/SKILL.md";
const role = (id: string) => "core/.codex/agents/" + id + ".toml";
const instructions = (id: string) =>
  (Bun.TOML.parse(read(role(id))) as { developer_instructions: string }).developer_instructions;
const shortPolling = /每(?:隔)?\s*60\s*[–—-]\s*120|分段等待并回报进度|分段\s*`sleep`/;

test("O01 long waits end on a native event and stale verification stops", () => {
  // A new SHA arrives before the wait expires. Stop the old run and discard its evidence.
  for (const path of [agents, skill("feature"), skill("verify")]) {
    const body = read(path);
    expect(body, path).toContain("wait_agent");
    expect(body, path).toMatch(/600\s*[–—-]\s*1200/);
    expect(body, path).toMatch(/原生(?:消息|事件)|消息事件/);
    expect(body, path).toMatch(/唤醒|提前返回/);
    expect(body, path).toMatch(/(?:作废|失效)[^\n]*(?:中止|停止?|取消)[^\n]*(?:旧轮|旧验证)/);
    expect(body, path).toMatch(
      /(?:旧轮|旧验证|过期|作废|失效)[^\n]*(?:证据|回执)|旧证据[^\n]*(?:禁|不得|不能)|(?:禁|不得|不能)[^\n]*旧证据/,
    );
    expect(body, path).not.toMatch(shortPolling);
  }
});

test("O02 agent instructions reserve reporting for terminal outcomes", () => {
  // A completed result, a blocked decision, and a safety stop each merit reporting.
  // A running job or a completed intermediate step does not.
  for (const [path, body] of [
    [agents, read(agents)],
    ...["executor", "implementer", "review-controller", "scanner"].map((id) => [role(id), instructions(id)]),
  ]) {
    expect(body, path).toContain("Silent-Until-Terminal/Blocked");
    expect(body, path).toContain("/root");
    for (const term of [/完成/, /阻塞/, /止损/, /结果/, /证据/, /裁决|决策/, /禁[^。\n]*心跳/]) {
      expect(body, path).toMatch(term);
    }
    expect(body, path).not.toMatch(shortPolling);
  }
});

test("O03 guidance gates full verification on stable and independently reviewed candidates", () => {
  // During implementation or repair run affected tests. Any open major finding,
  // unconverged review, or moving SHA keeps full verification out of this round.
  for (const id of ["feature", "verify"]) {
    const body = read(skill(id));
    expect(body, id).toMatch(/(?:开发|修补|修复)[^\n]*(?:受影响|定向)/);
    expect(body, id).toMatch(/独立评审[^\n]*收敛/);
    expect(body, id).toMatch(/(?:主要|重大)阻断[^\n]*(?:清零|关闭|解决)/);
    expect(body, id).toMatch(/SHA[^\n]*(?:稳定|锁定)/);
    expect(body, id).toMatch(/(?:重型|完整)[^\n]*forge verify|forge verify[^\n]*完整/);
    expect(body, id).toMatch(/(?:SHA|候选)[^\n]*(?:变化|改变|新提交)[^\n]*评审范围|新提交[^\n]*评审范围/);
  }
});

test("O04 timeout with zero business failures stops and goes to the operator", () => {
  // A nearly finished run exceeds timeout_ms with no business failure. It remains
  // a timeout; absent distribution data is unknown. Keep the evidence and escalate.
  for (const [path, body] of [
    [skill("verify"), read(skill("verify"))],
    [role("executor"), instructions("executor")],
  ]) {
    expect(body, path).toMatch(/timeout_ms[^\n]*0\s*项业务失败|0\s*项业务失败[^\n]*timeout_ms/);
    for (const term of [
      /立即止损|立即停止/,
      /文件数/,
      /耗时分布/,
      /实际耗时/,
      /超时配置|timeout_ms/,
      /脱敏证据/,
      /未知/,
      /不得[^\n]*通过|不能[^\n]*通过/,
      /(?:相同|同样|同一)条件[^\n]*(?:和|及|与|同)上限/,
      /操作者[^\n]*裁决|裁决[^\n]*操作者/,
      /调大[^\n]*timeout_ms/,
      /排查环境/,
      /拆分测试/,
      /(?:不得|禁止)[^\n]*(?:调参|调整)[^\n]*(?:改|修改)实例/,
    ])
      expect(body, path).toMatch(term);
  }
});

test("D01 public verification contract and documentation expose the selection protocol", () => {
  const fixture = sandbox();
  try {
    const contract = fixture.ok([
      process.execPath,
      join(kit, "src/bin/cli.ts"),
      "instance",
      "contract",
      "verification",
      "--json",
    ]);
    const instance = read("docs/src/03-control-plane/workbench-and-config.md");
    const engine = read("docs/src/02-workflow/causal-verification.md");
    const operations = read("docs/src/99-appendix/architecture-and-maintenance.md");
    const acceptance = read("docs/src/02-workflow/incremental-acceptance.md");
    for (const [name, body] of [
      ["CLI contract", contract],
      ["verification chapters", engine + "\n" + acceptance],
    ]) {
      for (const term of [
        "when_globs",
        "FORGE_VERIFY_BASE_SHA",
        "FORGE_VERIFY_CHANGED_FILES_FILE",
        "selected_stages",
        "skipped_stages",
        "no_matching_changes",
        "policy_sha256",
      ])
        expect(body, name).toContain(term);
      expect(body, name).toMatch(/read.only|只读/i);
      expect(body, name).toMatch(/clean.up|remov|delet|清理/i);
    }
    expect(engine).toMatch(
      /预演[^。]*(?:只读[^。]*(?:无副作用|不产生副作用|不启动执行[^。]*(?:改写账本|写入账本))|(?:无副作用|不产生副作用)[^。]*只读)/,
    );
    expect(instance).toContain("when_globs");
    expect(operations).toContain("test:affected");
    expect(operations).toContain("test:all");
    const glossary = [instance, engine, acceptance, operations, read(agents)].join("\n");
    for (const term of ["skill", "reference", "repo", "repo card", "checkout", "thread"]) {
      expect(glossary).toContain(term);
    }
    expect(glossary).toMatch(/任务规格|\.workbench\/specs\/<task-id>/);
    for (const [name, body] of [
      ["engine guide", engine],
      ["acceptance guide", acceptance],
      ["operations guide", operations],
    ]) {
      expect(body, name).not.toMatch(shortPolling);
    }
  } finally {
    fixture.cleanup();
  }
});
