import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

test("R1 Q2-04 delivery chapter distinguishes OPEN relay from handoff and explains recovery", () => {
  const chapter = readFileSync(join(kit, "docs/src/02-workflow/delivery-and-guard.md"), "utf8");
  const relay = chapter.split("\n\n").find((part) => /--spawn|forge rex relay/.test(part)) ?? "";
  expect(relay).toMatch(/OPEN/);
  expect(relay).toContain("--spawn");
  expect(relay).toContain("forge rex relay");
  expect(relay).toContain("$ready");
  expect(relay).toMatch(/(?:同一|相同)[^。]*(?:序号|relay_seq)[^。]*(?:一次|防重)/);
  expect(relay).toMatch(/失败[^。]*保留[^。]*(?:见证|接力)/);
  expect(relay).toMatch(/不确定[^。]*(?:核对|核验|确认)/);
  expect(chapter).toMatch(/HANDED_OFF/);
  expect(chapter).toMatch(/不确定[^。]*(?:核对|核验|确认)/);
});
