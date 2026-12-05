import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { digest, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

const reference = ".agents/skills/feature/references/default-engineering-standards.md";
const configPath = ".workbench/workbench.yaml";

test("sync installs the default engineering reference and gives target repository conventions precedence", () => {
  const s = sandbox();
  try {
    const source = releaseCLI(s);
    const manifest = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8")) as {
      managed: { copied_files: string[] };
    };
    expect(manifest.managed.copied_files).toContain(reference);
    s.ok([source, "init", s.work]);
    const sync = () => JSON.parse(s.ok([source, "sync", s.work]));
    const defaults = sync();
    const projectedPath = join(s.work, reference);
    const baseline = s.read(reference);
    const sourceReference = readFileSync(join(kit, "core", reference), "utf8");
    expect(defaults.lock.managed_files[reference]).toBe(digest(projectedPath));
    expect(baseline).toBe(sourceReference);
    const count = baseline.trimEnd().split("\n").length;
    expect(count).toBeGreaterThanOrEqual(35);
    expect(count).toBeLessThanOrEqual(50);
    const preface = baseline.split(/^## /m, 1)[0];
    for (const authority of [/formatter/i, /linter/i, /仓卡|repo(?:sitory)? card/i, /AGENTS\.local\.md/]) {
      expect(preface).toMatch(authority);
    }
    expect(preface).toMatch(/优先|takes? precedence/i);
    expect(preface).toMatch(/尚未规定|未规定|absent|when .*no/i);
    for (const rule of [
      /lint/i,
      /verify/i,
      /pre-commit/i,
      /120.*150/,
      /子目录|subdirector/i,
      /业务域|domain/i,
      /版本号|version/i,
      /日期|date/i,
      /工单号|ticket/i,
      /tests\/upgrade\//,
      /错误构造|error construction/i,
      /--help/,
      /退出 0|exit(?:s)? 0/i,
      /副作用|side effects/i,
    ])
      expect(baseline).toMatch(rule);

    const feature = s.read(".agents/skills/feature/SKILL.md");
    expect(feature).toContain("references/default-engineering-standards.md");
    const linkedGuidance = [
      ".codex/agents/implementer.toml",
      ".codex/agents/reviewer-quality.toml",
      ".agents/skills/apply/SKILL.md",
    ];
    for (const path of linkedGuidance) {
      const pointers = s
        .read(path)
        .split("\n")
        .filter((line) => line.includes(reference));
      expect(pointers).toHaveLength(1);
      expect(pointers[0]).toMatch(/未规定|absent|when .*no/i);
      if (path.includes("reviewer-quality")) {
        expect(pointers[0]).toMatch(/L2.*建议|L2.*suggestion/i);
        expect(pointers[0]).not.toContain("L1");
      }
    }

    const config = parse(s.read(configPath));
    config.repos = ["application"];
    s.privateFile(configPath, stringify(config));
    const localConventions = {
      "application/.prettierrc.json": '{"useTabs":true}\n',
      "application/AGENTS.local.md":
        "# Local engineering rules\n\nUse tabs and keep checks in the project test runner.\n",
      ".workbench/repos/application.md":
        "# Application\n\nUse the formatter and test layout already configured in this repository.\n",
    };
    for (const [path, text] of Object.entries(localConventions)) s.privateFile(path, text);
    const configured = sync();
    expect(configured.lock.managed_files[reference]).toBe(defaults.lock.managed_files[reference]);
    expect(s.read(reference)).toBe(baseline);
    for (const [path, text] of Object.entries(localConventions)) {
      expect(s.read(path)).toBe(text);
      expect(configured.lock.managed_files).not.toHaveProperty(path);
    }
    expect(sync().lock.managed_files).toEqual(configured.lock.managed_files);
    expect(JSON.parse(s.ok([s.forge, "doctor", ".", "--json"])).ok).toBe(true);
  } finally {
    s.cleanup();
  }
}, 60_000);
