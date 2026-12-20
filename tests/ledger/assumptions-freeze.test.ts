import { confirmSpecFromPrompt } from "../../src/ledger/spec/spec";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");
const english = "## Assumptions & Missing Inputs";
const chinese = "## 假设与缺失输入";

function put(task: string, name: string, body: string) {
  const dir = join(f.root, ".workbench/specs", task);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), body);
}

function freeze(task = "task") {
  return f.cli("ledger", ["freeze", task]);
}

function assertFrozen(task = "task") {
  const result = freeze(task);
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  const { event } = JSON.parse(result.stdout.toString());
  return JSON.parse(event.payload_json).assumptions;
}

function assertRejected(task = "task") {
  const before = f.ledger.getTaskEvents(task);
  const result = freeze(task);
  expect(result.exitCode).toBe(1);
  expect(f.ledger.getTaskEvents(task)).toEqual(before);
  return result.stderr.toString();
}

test("full freeze checks the SSOT even when the technical spec has a valid declaration", () => {
  const task = "full";
  expect(f.cli("ledger", ["open", "--id", task, "--title", task, "--depth", "full"]).exitCode).toBe(0);
  const opened = f.ledger.getTaskEvents(task).find((event) => event.event_type === "TASK_OPENED")!;
  expect(JSON.parse(opened.payload_json).assumptions_gate).toBe(true);
  put(task, "ssot.md", "# Requirements\nRelease boundaries.\n");
  put(task, "tech-spec.md", english + "\n- NONE\n");
  put(task, "test-spec.md", "Check the supported paths.");
  expect(assertRejected(task)).toContain("ssot.md");
  put(task, "ssot.md", chinese + "\n- conFirmed：Ship locally\n- CONFIRMED — Retain receipts");
  confirmSpecFromPrompt(f.ledger, task, "fixture");
  const summary = JSON.stringify(assertFrozen(task));
  for (const value of ["CONFIRMED", "Ship locally", "Retain receipts"]) expect(summary).toContain(value);
});

for (const declaration of ["NONE", "- NONE — all inputs supplied", "无", "- 无"]) {
  test("freezes the exclusive declaration " + declaration, () => {
    put(
      "task",
      "scope.md",
      [english, declaration, "## Examples", "```md", english, "- OPEN: fake", "```"].join("\n"),
    );
    expect(JSON.stringify(assertFrozen())).toContain("NONE");
  });
}

for (const table of [
  "| Status | Description |\n| :--- | ---: |\n| confirmed | Local approval |",
  "| 主题 | 状态 | 说明 |\n| --- | --- | --- |\n| 审批 | CONFIRMED | Local approval |",
]) {
  test("freezes assumptions declared by table " + table.split("\n")[0], () => {
    put("task", "scope.md", chinese + "\n" + table);
    const summary = JSON.stringify(assertFrozen());
    expect(summary).toContain("CONFIRMED");
    expect(summary).toContain("Local approval");
  });
}

test("malformed assumptions cannot append a freeze event", () => {
  for (const text of [
    "# Requirements\nNo section",
    "````md\n" + english + "\n- NONE\n```\n" + chinese + "\n无\n````",
    "~~~md\n" + english + "\nNONE\n~~~",
    "### Assumptions & Missing Inputs\nNONE",
    english + "\n## Next\n- NONE",
    english + "\nNONE\n" + chinese + "\n无",
    english + "\nNONE\n- CONFIRMED: extra",
    english + "\nOnly prose",
    english + "\n- MAYBE: uncertain",
    english + "\n- CONFIRMED:  ",
    english + "\n| Status | Description |\n| --- | --- |\n| DEFERRED | Missing input |",
    english + "\n- CONFIRMED: Local\n| Status | Description |\n| --- | --- |\n| confirmed | Local |",
  ]) {
    put("task", "scope.md", text);
    expect(assertRejected(), text).toMatch(/NONE|CONFIRMED/);
  }
});

test("reports all open inputs and freezes only after operator decisions are recorded", () => {
  const scope = (a: string, b: string) =>
    put(
      "task",
      "scope.md",
      [
        english,
        "- " + a + ": Support window",
        "- " + b + "：Release owner",
        "- CONFIRMED — Local delivery",
      ].join("\n"),
    );
  scope("open", "OPEN");
  const first = assertRejected();
  for (const value of ["Support window", "Release owner", "CONFIRMED"]) expect(first).toContain(value);
  expect(first).toMatch(/operator|操作者/i);
  scope("CONFIRMED", "OPEN");
  expect(assertRejected()).toContain("Release owner");
  scope("CONFIRMED", "CONFIRMED");
  const summary = JSON.stringify(assertFrozen());
  for (const value of ["Support window", "Release owner", "Local delivery"]) expect(summary).toContain(value);
});
