import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { executorFixture } from "../helpers/executor";

const f = executorFixture("0.5");

test("freeze reports nested open inputs at both common list indents", () => {
  const dir = join(f.root, ".workbench/specs/task");
  mkdirSync(dir, { recursive: true });
  const before = f.ledger.getTaskEvents("task");
  for (const indent of ["  ", "    "]) {
    const scope = [
      "## 假设与缺失输入",
      "- CONFIRMED: Local release",
      indent + "- CONFIRMED: Check policy",
      indent.repeat(2) + "- OPEN: Release owner",
      indent + "- OPEN: Support window",
    ].join("\n");
    writeFileSync(join(dir, "scope.md"), scope);
    const result = f.cli("ledger", ["freeze", "task"]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr.toString()).toMatch(
      /scope\.md:4: OPEN: Release owner[\s\S]*scope\.md:5: OPEN: Support window/,
    );
    expect(f.ledger.getTaskEvents("task")).toEqual(before);
  }
});
