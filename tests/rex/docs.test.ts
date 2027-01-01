import { currentVersion } from "../helpers/current-version";
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { kit } from "../helpers/sandbox";

const read = (path: string) => readFileSync(join(kit, path), "utf8");

test("T07-1 release, bilingual landing pages and discoverable Rex guide", () => {
  expect(JSON.parse(read("package.json")).version).toBe(currentVersion);
  expect(Bun.TOML.parse(read("kit.toml"))).toMatchObject({ kit: { version: currentVersion } });
  expect(read("CHANGELOG.md")).toMatch(/^## v0\.13\.14 — 2026-12-26$/m);
  expect(read("CHANGELOG.md")).toMatch(/^## v0\.13\.13 — 2026-12-26$/m);
  expect(read("CHANGELOG.md")).toMatch(/^## v0\.13\.11.*2026-12-26$/m);
  const english = read("README.md");
  const chinese = read("README.zh-CN.md");
  for (const [body, pattern] of [
    [english, /Native Rex experience[^\n]+/],
    [chinese, /Rex 原生体验[^\n]+/],
  ] as const) {
    const summary = body.match(pattern)?.[0] ?? "";
    expect(summary).toMatch(/macOS/);
    expect(summary).toMatch(/questions|问/);
    expect(summary).toMatch(/notifications|通知/);
    expect(summary).toMatch(/approval|审批/);
    expect(summary).toMatch(/automatically|自动命名/);
    expect(summary).toMatch(/without Rex|无 Rex/);
    expect(summary).toMatch(/planned|后续/);
    expect(body).toContain("https://github.com/openai/codex");
    expect(body).toContain("https://www.superlogical.com/rex");
    expect(body).not.toMatch(/!\[[^\]]*(?:screenshot|截图)[^\]]*\]/i);
  }
  expect(read("docs/src/SUMMARY.md")).toContain("(03-control-plane/rex.md)");
  const guide = read("docs/src/03-control-plane/rex.md");
  for (const term of [
    "forge rex install",
    "forge rex status",
    "forge rex uninstall",
    "Forge: Approve Pending",
    "forge ask",
    "forge rex sessions",
    "通知",
    "会话",
    "恢复",
  ])
    expect(guide).toContain(term);
});
