import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

test("S02 triage instructions name the evidence workflow, outcome and handoff", () => {
  const triage = readFileSync(join(kit, "core/.agents/skills/triage/SKILL.md"), "utf8");
  const window = triage.search(/时间窗|time window/i);
  const discovery = triage.indexOf("rt list");
  expect(window).toBeGreaterThanOrEqual(0);
  expect(discovery).toBeGreaterThan(window);
  for (const meaning of [
    /环境|environment/i,
    /对象|object|target/i,
    /保证|保障|guarantee/i,
    /只读|read.only/i,
    /可证伪|falsif/i,
    /原语|primitive/i,
    /代码|code/i,
    /现象|symptom/i,
    /证据|evidence/i,
    /判定|assessment/i,
    /影响面|影响范围|impact/i,
    /下一步|next step/i,
    /数据问题|data issue/i,
    /配置问题|configuration issue/i,
    /代码 (bug|缺陷)|代码缺陷|code bug/i,
    /证据不足|insufficient evidence/i,
    /根因|root cause/i,
    /bugfix/,
    /写入|修改线上数据|write/i,
    /配置|config/i,
    /重启|restart/i,
    /操作人|操作者|operator|ship/i,
  ])
    expect(triage).toMatch(meaning);
});
