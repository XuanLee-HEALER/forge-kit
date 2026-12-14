import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { parse, stringify } from "yaml";
import { historicalKit } from "../helpers/historical-kit";
import { kit, sandbox } from "../helpers/sandbox";

test("README preserves content outside the approved review and installation changes", () => {
  // SHA-256 of the same protected text at 0e252c19, usable in shallow offline checkouts.
  const readme = historicalReadme();
  const protectedText = readme
    .replace(/^\| \*\*L2 .*\n/m, "")
    .replace(/(?<=^- \*\*统一入口[^\n]*\n)[\s\S]*?(?=^- \*\*任务账本)/m, "")
    .replace(/^```mermaid\n[\s\S]*?^```\n/m, "")
    .replace(/(?<=^#### 3\. 四维独立 Review\n)[\s\S]*?(?=\n#### 4\.)/m, "");
  expect(createHash("sha256").update(protectedText).digest("hex")).toBe(
    "99f92e226a0a6fb25eb18d61ebdea266018bbcad60a319fceeacaabb27db22ba",
  );
  expect(readme).toContain("forge ledger review-record");
});

test("T12 README changes only the approved v0.5.7 delivery sentence", () => {
  const readme = historicalReadme();
  const approved =
    "交付前，至少有一个角色沿提交链无空洞覆盖任务基线至交付 HEAD，且所有已启动角色均无未解除的评审失败";
  const previous = "交付 HEAD 至少有一份从任务基线审起的通过报告";
  expect(readme.split("\n")[100]).toContain(approved);
  // Hash of the entire README at fec8d0b, including its final newline.
  expect(createHash("sha256").update(readme.replace(approved, previous)).digest("hex")).toBe(
    "1732e1bcfbbb0837019e367fcf5a0c142abce11b50e0a0e311b36dd306bee8a4",
  );
});

function historicalReadme() {
  const s = sandbox();
  try {
    return readFileSync(join(historicalKit(s, "0.6.0"), "README.md"), "utf8");
  } finally {
    s.cleanup();
  }
}

test("current distribution removes stale JS bundles and retired protocol configuration", () => {
  const temp = mkdtempSync(join(tmpdir(), "forge-dist-contract-"));
  try {
    // Build a private copy so a failed or interrupted check cannot alter a developer's dist.
    for (const part of ["package.json", "kit.toml", "src", "scripts", "ui"]) {
      cpSync(join(kit, part), join(temp, part), {
        recursive: true,
        filter: (path) => !/(?:^|\/)(node_modules|dist)(?:\/|$)/.test(path),
      });
    }
    symlinkSync(join(kit, "node_modules"), join(temp, "node_modules"));
    const manifest = JSON.parse(readFileSync(join(temp, "package.json"), "utf8"));
    expect(manifest.version).toBe("0.11.6");
    expect(JSON.stringify(manifest)).not.toContain("review-agents");
    expect(Bun.TOML.parse(readFileSync(join(temp, "kit.toml"), "utf8"))).toMatchObject({
      kit: { version: manifest.version },
      managed: { bin_bundles: ["cli.js"] },
    });
    mkdirSync(join(temp, "dist"));
    writeFileSync(join(temp, "dist/stale.js"), "stale");
    const build = () => Bun.spawnSync([process.execPath, "run", "build"], { cwd: temp });
    const readOutput = () =>
      ["cli.js", "ui-server.js", "ui/index.html", "ui/app.js", "ui/app.css"].map((path) =>
        readFileSync(join(temp, "dist", path), "utf8"),
      );
    const unknown = join(temp, "dist/operator.txt");
    writeFileSync(unknown, "operator data");
    const refused = build();
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr.toString()).toContain("operator.txt");
    expect(readFileSync(unknown, "utf8")).toBe("operator data");
    expect(readFileSync(join(temp, "dist/stale.js"), "utf8")).toBe("stale");
    rmSync(unknown);
    const result = build();
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    expect(readdirSync(join(temp, "dist")).sort()).toEqual(["cli.js", "ui", "ui-server.js"]);
    expect(readdirSync(join(temp, "dist", "ui")).sort()).toEqual(["app.css", "app.js", "index.html"]);
    const first = readOutput();
    const repeated = build();
    expect(repeated.exitCode, repeated.stderr.toString()).toBe(0);
    expect(readOutput()).toEqual(first);
    const [, service, index, application, css] = first;
    expect(service).toContain("Forge UI listening on");
    expect(service).toContain("text/event-stream");
    expect(index).toContain("app.js");
    expect(index).toContain("app.css");
    expect(application).toContain("/api/instances");
    expect(css).toMatch(/(?:^|[{},])\.steps\s*\{/);
    expect(css).not.toContain(".skew-y-12");
    expect(css).not.toMatch(/(?:^|[{},])\.carousel\s*\{/);
    const bundlePath = join(temp, "dist/cli.js");
    const bundle = readFileSync(bundlePath, "utf8");
    const license = readFileSync(join(temp, "node_modules/sh-syntax/LICENSE"), "utf8");
    const notices = readFileSync(join(temp, "scripts/wasm-licenses.txt"), "utf8");
    expect(bundle.match(/\/\*! sh-syntax license\n([\s\S]*?)\n\*\//)?.[1]).toBe(`${license}\n${notices}`);
    const out = Bun.spawnSync([process.execPath, bundlePath, "--help"], { cwd: temp });
    expect(out.exitCode, out.stderr.toString()).toBe(0);
    for (const path of ["core/AGENTS.md", "core/.agents/skills/ship/SKILL.md", "templates/workbench.yaml"]) {
      const source = readFileSync(join(kit, path), "utf8");
      expect(source).not.toMatch(/atomic_pr_hosts|forge\.atomic-pr\.v1|forge\/atomic-pr\/v1/);
    }
    for (const path of new Bun.Glob("**/*").scanSync({
      cwd: join(kit, "core"),
      dot: true,
      onlyFiles: true,
    })) {
      let source = readFileSync(join(kit, "core", path), "utf8");
      // The child workflow may name the FAT evidence, approval and delivery endpoint.
      if (path === ".agents/skills/subtask/SKILL.md")
        source = source
          .replace("逐仓最新 FAT 和评审状态", "")
          .replace("<local|push|fat>", "")
          .replace("获准的 FAT 环境", "");
      expect(source, path).not.toMatch(/\bFAT\b|\bHurl\b/i);
    }
    expect(bundle).not.toMatch(/forge\.atomic-pr\.v1|forge\/atomic-pr\/v1/);
    for (const path of [
      "review-agents/package.json",
      "review-agents/src",
      "src/forge-review.ts",
      "src/ledger/review-fallback.ts",
    ]) {
      expect(existsSync(join(kit, path)), path).toBe(false);
    }
    expect(readFileSync(join(kit, "core/AGENTS.md")).length).toBeLessThan(8000);
    for (const obsolete of ["docs/designs", "docs", "packs"])
      expect(existsSync(join(kit, obsolete))).toBe(false);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}, 45_000);

test("D1 effective review skill and read-only roles can load the installed rubrics", () => {
  const s = sandbox();
  const resource = "references/risk-rubric.md";
  const installed = `.agents/skills/review/${resource}`;
  const apiResource = "references/api-doc-rubric.md";
  const installedApi = `.agents/skills/review/${apiResource}`;
  try {
    s.fresh();
    const skill = (id: string) => JSON.parse(s.ok([s.forge, "instance", "show", "skill", id, "--json"]));
    const review = skill("review");
    const referencePath = join(dirname(review.value.path), resource);
    expect(review.source).toBe("core");
    expect(review.value.body).toContain(`](${resource})`);
    const guidance: string = review.value.body;
    expect(guidance).toMatch(/forge ledger reviews[\s\S]+spawn_agent[\s\S]+fork_turns="none"/);
    expect(guidance).toMatch(/续聊所有必需角色[^\n]*受修复影响的其他角色[^\n]*followup_task[^\n]*原会话 ID/);
    expect(guidance).toMatch(/原会话不可续聊或规格 amend[^\n]*新开会话全审/);
    expect(guidance).toMatch(/incomplete[^\n]*原会话扩大范围[^\n]*缺证区间/);
    expect(guidance).toContain(`](${apiResource})`);
    for (const rule of ["required_roles", "role_triggers", "readiness"]) expect(guidance).toContain(rule);
    const core = readFileSync(referencePath, "utf8");
    expect(core).toBe(readFileSync(join(kit, "core", installed), "utf8"));
    const rubric = readFileSync(join(dirname(review.value.path), apiResource), "utf8");
    expect(rubric).toBe(readFileSync(join(kit, "core", installedApi), "utf8"));
    for (const concept of [
      /\bHTTP\b/i,
      /\bRPC\b/i,
      /\bCLI\b/i,
      /\bSDK\b/i,
      /公开.*schema|public.*schema/i,
      /生成.*文档|generated.*doc/i,
      /用途|purpose/i,
      /权限|permission/i,
      /字段.*语义|field.*semantic/i,
      /边界|boundar/i,
      /错误|error/i,
      /联调|可运行|runnable/i,
      /产物.*同步|同步.*产物|generated.*sync/i,
      /\bL1\b/,
      /Must-Fix/i,
      /blocked/i,
    ])
      expect(rubric, concept.source).toMatch(concept);
    for (const id of ["grill", "feature", "pr-triage"]) expect(skill(id).value.body).toContain(installed);
    for (const role of ["business", "quality", "simplify", "comments"]) {
      const values = Bun.TOML.parse(s.read(`.codex/agents/reviewer-${role}.toml`)) as {
        developer_instructions: string;
      };
      expect(values).toMatchObject({ name: `reviewer-${role}`, sandbox_mode: "read-only" });
      expect(values.developer_instructions).toContain(installed);
      if (role === "comments") expect(values.developer_instructions).toContain(installedApi);
      const habits = values.developer_instructions
        .split("\n")
        .filter((line) => line.includes("git diff --stat"));
      expect(habits).toHaveLength(1);
      expect(habits[0]).toMatch(/git diff --stat.*按文件.*上下文.*新改动.*已审代码.*交互/);
    }

    const privateDir = ".workbench/overrides/review";
    const body =
      "---\nname: review\ndescription: Site review guidance\n---\n[Site rubric](references/risk-rubric.md)\n";
    const privateSkill = s.privateFile(`${privateDir}/SKILL.md`, body);
    s.privateFile(`${privateDir}/${resource}`, "Site review rubric.\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    s.privateFile(
      ".workbench/workbench.yaml",
      stringify({ ...config, extensions: { ...config.extensions, skills: { review: privateDir } } }),
    );
    const sync = [s.forge, "sync", s.work];
    for (let i = 0; i < 2; i++) {
      s.ok(sync);
      const local = skill("review");
      expect(local.source).toBe(realpathSync(privateSkill));
      expect(local.value.description).toBe("Site review guidance");
      expect(readFileSync(join(dirname(local.value.path), resource), "utf8")).toBe("Site review rubric.\n");
      expect(s.read(installed)).toBe("Site review rubric.\n");
      expect(s.read(`${privateDir}/SKILL.md`)).toBe(body);
    }
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);
