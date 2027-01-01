import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { digest, historicalKit } from "../helpers/historical-kit";
import { bootstrap, kit, sandbox } from "../helpers/sandbox";
import { repo, commit } from "./live-map-fixture";

test("INV-06/09 effective Skill and README expose the live-map commands", () => {
  const s = sandbox();
  try {
    const root = repo(s, ".");
    commit(s, ".", "fixture for the README", { "src/audit/receipt.ts": "export const receipt = true;\n" });
    const historicalReadme = readFileSync(join(historicalKit(s, "0.6.1"), "README.md"), "utf8");
    // Preserve the pre-rewrite README contract from commit 81a3f2e even in shallow checkouts.
    const preRewrite = join(kit, "tests/fixtures/readme-81a3f2e.md");
    expect(digest(preRewrite)).toBe("eda42105c096141fee6bfb930a8d024e8af73c9ca3006a7310693f447360cbc5");
    const readme = readFileSync(preRewrite, "utf8");
    const historicalLines = historicalReadme.trimEnd().split("\n").length;
    expect(historicalLines).toBeGreaterThanOrEqual(130);
    expect(historicalLines).toBeLessThanOrEqual(180);
    const mapPath = "docs/src/03-workbench/living-map.md";
    expect(readme).toContain(`[活地图](${mapPath})`);
    const map = readFileSync(join(kit, "docs/src/03-control-plane/workbench-and-config.md"), "utf8");
    for (const command of ["forge apply --json", "forge apply check", "forge apply status"])
      expect(map).toContain(command);

    // Each public Forge example can run in this fixture without reaching an external endpoint.
    for (const guide of [historicalReadme, readme]) {
      expect(guide).toMatch(/```mermaid/);
      for (const label of ["L0", "L1", "L2"]) expect(guide).toContain(label);
      const examples = guide
        .split("\n")
        .filter((line) => line.startsWith("forge "))
        .map((line) => line.split(/\s+/).slice(1));
      expect(examples.length).toBeGreaterThan(0);
      for (const [command, ...args] of examples)
        s.ok([command === "init" ? bootstrap : s.forge, command!, ...args]);
    }
    const summary = readFileSync(join(kit, "docs/src/SUMMARY.md"), "utf8");
    expect(summary).toContain("(03-control-plane/workbench-and-config.md)");
    expect(summary).toContain("(00-start/quick-start.md)");
    for (const file of ["README.md", "README.zh-CN.md"]) {
      const page = readFileSync(join(kit, file), "utf8");
      expect(page).toContain("(docs/src/SUMMARY.md)");
      expect(page).toContain("/docs/");
      expect(page).toMatch(/```mermaid/);
      for (const label of ["L0", "L1", "L2"]) expect(page).toContain(label);
      const commands = page
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.startsWith("forge "));
      expect(commands).toEqual([
        "forge --version",
        'forge init "$workspace"',
        'forge add-repo "$workspace" --workbench "$workspace"',
        'forge ui serve --cwd "$workspace"',
      ]);
      for (const line of commands) {
        const args = line
          .split(/\s+/)
          .slice(1)
          .map((argument) => (argument === '"$workspace"' ? root : argument));
        // The real foreground service and offline Book are exercised by the portable smoke test.
        if (args[0] === "ui") args.push("--help");
        s.ok([args[0] === "init" ? bootstrap : s.forge, ...args]);
      }
    }
    expect(s.ok([s.forge, "--help"])).toContain("apply");
    s.ok([s.forge, "apply", "--focus", "src/audit", "--json"]);
    const effective = (name: string) =>
      JSON.parse(s.ok([s.forge, "instance", "show", "skill", name, "--json"]));
    const original = effective("apply");
    expect(original.source).toBe("core");
    const body = original.value.body;
    for (const item of [
      "forge apply check",
      "forge apply status",
      "Domain Index",
      "anchored_paths",
      "last_verified_sha",
      "UNCHANGED",
      "CHANGED",
      "BROKEN",
      "UNMAPPED",
      "1~3",
      "1~3 行",
      "archived",
      "配置",
    ])
      expect(body).toContain(item);
    for (const name of ["grill", "bugfix"]) {
      const guidance = effective(name).value.body;
      expect(guidance).toMatch(/apply/);
      expect(guidance).toMatch(/(卡|文档棘轮)/);
    }
    const source = join(root, ".agents/skills");
    s.ok([s.forge, "sync", root]);
    s.ok([s.forge, "sync", root]);
    expect(readdirSync(source).filter((name) => name === "apply")).toEqual(["apply"]);
    expect(effective("apply")).toEqual(original);
    expect(existsSync(join(root, "src", "domains"))).toBe(false);
  } finally {
    s.cleanup();
  }
}, 30_000);
