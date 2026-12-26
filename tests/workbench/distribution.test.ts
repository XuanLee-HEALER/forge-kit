import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { runDocsBuild } from "../helpers/docs-build";
import { digest, historicalKit } from "../helpers/historical-kit";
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

const observatory = "03-workbench/observatory.html";
const currentDistribution = [".docs-output.json", "cli.js", "docs", "ui", "ui-server.js"];
const uiOutput = ["cli.js", "ui-server.js", "ui/index.html", "ui/app.js", "ui/app.css"];

function bookDigests(root: string) {
  return Array.from(new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true }))
    .sort()
    .map((path) => [path, digest(join(root, path))]);
}

/** Check the complete output at the command entry point, including real chapters and hashed assets. */
function checkBook(dist: string) {
  expect(readdirSync(dist).sort()).toEqual(currentDistribution);
  expect(readdirSync(join(dist, "ui")).sort()).toEqual(["app.css", "app.js", "index.html"]);
  const root = join(dist, "docs");
  const index = readFileSync(join(root, "index.html"), "utf8");
  expect(index).toContain("forge-kit 设计与架构档案");
  expect(readFileSync(join(root, observatory), "utf8")).toContain("Observatory 只读架构与实时推送");
  const summary = readFileSync(join(kit, "docs/src/SUMMARY.md"), "utf8");
  for (const [, chapter] of summary.matchAll(/\]\(([^()]+)\.md\)/g)) {
    const rendered = readFileSync(
      join(root, chapter === "README" ? "index.html" : chapter + ".html"),
      "utf8",
    );
    expect(rendered, chapter).toContain("</h1>");
  }
  const files = bookDigests(root);
  for (const pattern of [
    /^searchindex-.*\.js$/,
    /^css\/.*\.css$/,
    /^fonts\/.*\.woff2$/,
    /^mermaid-.*\.min\.js$/,
  ]) {
    const asset = files.find(([path]) => pattern.test(path))?.[0];
    expect(asset, pattern.source).toBeDefined();
    expect(lstatSync(join(root, asset!)).size).toBeGreaterThan(0);
  }
  expect(readFileSync(join(root, observatory), "utf8")).toMatch(/src="[^"\n]*mermaid-[^"\n]+\.min\.js"/);
  return files;
}

/** Compare each packed document with the corresponding output from the default build. */
function checkPackedBook(
  s: ReturnType<typeof sandbox>,
  source: string,
  book: ReturnType<typeof bookDigests>,
) {
  const packageDir = join(s.root, "package-dir");
  mkdirSync(packageDir);
  s.ok(["bun", "pm", "pack", "--ignore-scripts", "--destination", packageDir], source);
  const archives = readdirSync(packageDir);
  expect(archives).toEqual(["forge-kit-0.13.11.tgz"]);
  const archive = join(packageDir, archives[0]);
  const listed = s.ok(["tar", "-tzf", archive]).trim().split("\n");
  for (const path of uiOutput) expect(listed).toContain("package/dist/" + path);
  for (const path of ["LICENSE", "README.md", "README.zh-CN.md"]) expect(listed).toContain("package/" + path);
  expect(listed).not.toContain("package/dist/.docs-output.json");
  expect(listed).not.toContain("package/docs/src/SUMMARY.md");
  s.ok(["tar", "-xzf", archive, "-C", packageDir]);
  expect(bookDigests(join(packageDir, "package/dist/docs"))).toEqual(book);
}

/** Build old outputs from book sources, then restore the current input and rebuild in place. */
function rebuildBook(s: ReturnType<typeof sandbox>, source: string, book: ReturnType<typeof bookDigests>) {
  const custom = join(s.root, "custom-dist");
  const summaryPath = join(source, "docs/src/SUMMARY.md");
  const configPath = join(source, "docs/book.toml");
  const oldChapter = join(source, "docs/src/01-architecture/obsolete.md");
  const oldScript = join(source, "docs/obsolete-resource.js");
  const summary = readFileSync(summaryPath, "utf8");
  const config = readFileSync(configPath, "utf8");
  writeFileSync(oldChapter, "# Obsolete chapter\n");
  writeFileSync(oldScript, "console.log('obsolete fixture');\n");
  writeFileSync(summaryPath, summary + "\n- [Obsolete chapter](01-architecture/obsolete.md)\n");
  writeFileSync(configPath, config.replace("additional-js = [", 'additional-js = ["obsolete-resource.js", '));
  runDocsBuild(s, ["scripts/build.ts", custom], source);
  const previous = checkBook(custom).map(([path]) => path);
  const obsoleteChapter = "01-architecture/obsolete.html";
  const obsoleteScript = previous.find((path) => /^obsolete-resource-[a-f\d]+\.js$/.test(path));
  expect(previous).toContain(obsoleteChapter);
  expect(obsoleteScript).toBeDefined();

  writeFileSync(summaryPath, summary);
  writeFileSync(configPath, config);
  rmSync(oldChapter);
  rmSync(oldScript);
  writeFileSync(join(custom, "stale.js"), "stale");
  runDocsBuild(s, ["scripts/build.ts", custom], source);
  expect(checkBook(custom)).toEqual(book);
  expect(existsSync(join(custom, "docs", obsoleteChapter))).toBe(false);
  expect(existsSync(join(custom, "docs", obsoleteScript!))).toBe(false);
  return custom;
}

/** Record relative paths, file digests, symlink targets and special-file types without following links. */
function outputSnapshot(root: string, parent = ""): string[][] {
  return readdirSync(join(root, parent))
    .sort()
    .flatMap((name) => {
      const relative = join(parent, name);
      const path = join(root, relative);
      const entry = lstatSync(path);
      if (entry.isDirectory()) return [[relative, "directory"], ...outputSnapshot(root, relative)];
      if (entry.isSymbolicLink()) return [[relative, "link", readlinkSync(path)]];
      if (entry.isFile()) return [[relative, "file", digest(path)]];
      return [[relative, "special", String(entry.mode)]];
    });
}

/** Exercise refusals through the complete build and compare both the distribution and external sentinels. */
function checkRefusals(s: ReturnType<typeof sandbox>, source: string, goodDist: string) {
  const outside = join(s.root, "outside");
  mkdirSync(outside);
  const sentinel = join(outside, "index.html");
  writeFileSync(sentinel, "operator data outside the distribution");
  const outsideBefore = outputSnapshot(outside);
  const cases: [string, (entry: string) => void][] = [
    ["docs", (entry) => symlinkSync(outside, entry)],
    ["docs/03-workbench", (entry) => symlinkSync(outside, entry)],
    ["docs/index.html", (entry) => symlinkSync(sentinel, entry)],
    [
      "docs/fonts/special.woff2",
      (entry) => {
        s.ok(["mkfifo", entry]);
      },
    ],
    ["docs/unmanaged.html", (entry) => writeFileSync(entry, "operator data")],
    ["ui/operator.txt", (entry) => writeFileSync(entry, "operator data")],
    ["operator.txt", (entry) => writeFileSync(entry, "operator data")],
  ];
  const badDist = join(s.root, "bad-dist");
  for (const [path, setup] of cases) {
    cpSync(goodDist, badDist, { recursive: true });
    const entry = join(badDist, path);
    if (existsSync(entry)) rmSync(entry, { recursive: true });
    setup(entry);
    writeFileSync(join(badDist, "stale.js"), "stale");
    const before = outputSnapshot(badDist);
    const refused = s.run([process.execPath, "scripts/build.ts", badDist], source);
    expect(refused.code, path).not.toBe(0);
    expect(refused.err, path).toContain(path);
    expect(outputSnapshot(badDist), path).toEqual(before);
    expect(outputSnapshot(outside), path).toEqual(outsideBefore);
    rmSync(badDist, { recursive: true });
  }
}

test("T12 v0.12.5 B02/B04/B05 complete distribution packs the current book and rebuilds only known outputs", async () => {
  const s = sandbox();
  try {
    // Build a private copy so a failed or interrupted check cannot alter a developer's dist.
    const temp = join(s.root, "source");
    mkdirSync(temp);
    for (const part of [
      "package.json",
      "LICENSE",
      "README.md",
      "README.zh-CN.md",
      "kit.toml",
      "bun.lock",
      "bin",
      "core",
      "docs",
      "src",
      "scripts",
      "templates",
      "ui",
    ]) {
      cpSync(join(kit, part), join(temp, part), {
        recursive: true,
        filter: (path) => !/(?:^|\/)(node_modules|dist|docs\/book)(?:\/|$)/.test(path),
      });
    }
    symlinkSync(join(kit, "node_modules"), join(temp, "node_modules"));
    const manifest = JSON.parse(readFileSync(join(temp, "package.json"), "utf8"));
    expect(manifest.version).toBe("0.13.11");
    expect(Object.keys(manifest.dependencies).sort()).toEqual(["commander", "sh-syntax", "yaml"]);
    expect(Object.keys(manifest.devDependencies).sort()).toEqual([
      "@biomejs/biome",
      "@types/bun",
      "playwright-core",
      "preact",
      "typescript",
    ]);
    const lock = readFileSync(join(temp, "bun.lock"), "utf8");
    expect(lock).not.toMatch(/(?:tailwindcss|daisyui|lucide-preact|mdast-util-|micromark)/);
    expect(manifest.files).toContain("dist/docs");
    expect(JSON.stringify(manifest)).not.toContain("review-agents");
    expect(Bun.TOML.parse(readFileSync(join(temp, "kit.toml"), "utf8"))).toMatchObject({
      kit: { version: manifest.version },
      managed: { bin_bundles: ["cli.js"] },
    });
    runDocsBuild(s, ["run", "build"], temp);
    const dist = join(temp, "dist");
    const book = checkBook(dist);
    checkPackedBook(s, temp, book);
    const custom = rebuildBook(s, temp, book);
    checkRefusals(s, temp, dist);

    const readOutput = (root: string) => uiOutput.map((path) => readFileSync(join(root, path), "utf8"));
    const first = readOutput(dist);
    expect(readOutput(custom)).toEqual(first);
    const [, service, index, application, css] = first;
    expect(service).toContain("Forge UI listening on");
    expect(service).toContain("text/event-stream");
    expect(index).toContain("app.js");
    expect(index).toContain("app.css");
    expect(application).toContain("/api/instances");
    expect(application).not.toMatch(/mdast|micromark|lucide-preact/);
    expect(service).not.toMatch(/sh-syntax|main\.wasm|embedded-shell-parser|runbook-create|record-decision/);
    const serviceImports = new Bun.Transpiler({ loader: "js" }).scanImports(service);
    expect(serviceImports.some(({ path }) => /sh-syntax|runbook/.test(path))).toBe(false);
    expect(css).not.toMatch(/@(?:import|tailwind|plugin|source|apply)\b/);
    for (const rule of [
      ".step-icon",
      ".loading-spinner",
      ".loading-xs",
      "box-sizing:border-box",
      ".file-columns",
    ]) {
      expect(css).toContain(rule);
    }
    expect(css).toMatch(/(?:^|[{},])\.steps\s*\{/);
    expect(/@keyframes|animateTransform/.test(css)).toBe(true);
    expect(application).toContain("Lucide 1.91.0 icon licenses");
    expect(application).toContain("ISC License");
    await checkBundleInputs(temp);
    expect(css).not.toContain(".skew-y-12");
    expect(css).not.toMatch(/(?:^|[{},])\.carousel\s*\{/);
    const bundlePath = join(temp, "dist/cli.js");
    const bundle = readFileSync(bundlePath, "utf8");
    const license = readFileSync(join(temp, "node_modules/sh-syntax/LICENSE"), "utf8");
    const notices = readFileSync(join(temp, "scripts/wasm-licenses.txt"), "utf8");
    expect(bundle.match(/\/\*! sh-syntax license\n([\s\S]*?)\n\*\//)?.[1]).toBe(`${license}\n${notices}`);
    expect(bundle).toContain("gunzipSync");
    const out = Bun.spawnSync([process.execPath, bundlePath, "--help"], { cwd: temp });
    expect(out.exitCode, out.stderr.toString()).toBe(0);
    checkStandaloneVerification(bundlePath, bundle);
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
      if (path === ".agents/skills/ship/SKILL.md" || path === ".agents/skills/verify/SKILL.md")
        source = source.replace("FAT 中间部署验收和仅提未合并 PR", "");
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
    for (const obsolete of ["docs/designs", "packs"]) expect(existsSync(join(kit, obsolete))).toBe(false);
  } finally {
    s.cleanup();
  }
}, 45_000);

/** Inspect resolved inputs so tree-shaken or minified package names cannot mask an unwanted graph edge. */
async function checkBundleInputs(root: string) {
  const [service, application, cli] = await Promise.all(
    ["src/ui/http/server.ts", "ui/src/main.tsx", "src/bin/cli.ts"].map(async (entrypoint) => {
      const browser = entrypoint.startsWith("ui/");
      const result = await Bun.build({
        entrypoints: [join(root, entrypoint)],
        target: browser ? "browser" : "bun",
        ...(browser ? { tsconfig: join(root, "ui/tsconfig.json") } : {}),
        minify: true,
        metafile: true,
      });
      expect(result.success).toBe(true);
      const meta = typeof result.metafile === "string" ? JSON.parse(result.metafile) : result.metafile;
      expect(meta).toBeDefined();
      return Object.keys(meta.inputs);
    }),
  );
  expect(
    service.filter((path) =>
      /sh-syntax|src\/ledger\/(?:store|schema|tasks|transactions|base\/(?:schema|transactions)|task-lifecycle\/(?:tasks|task-attachments))\.ts$|src\/ledger\/delivery\/.*runbook|src\/ledger\/archive\/files(?:-staging)?\.ts$/.test(
        path,
      ),
    ),
  ).toEqual([]);
  expect(service.some((path) => path.endsWith("src/ledger/base/read-queries.ts"))).toBe(true);
  expect(application.filter((path) => /mdast|micromark|lucide-preact/.test(path))).toEqual([]);
  expect(application.some((path) => path.endsWith("ui/src/icons.tsx"))).toBe(true);
  expect(
    cli.filter((path) => /(?:^|\/)(?:src\/ui\/http|ui\/src|docs)\/|mdast|micromark|preact/.test(path)),
  ).toEqual([]);
  expect(cli.some((path) => path.includes("sh-syntax"))).toBe(true);
  const buildUi = readFileSync(join(root, "scripts/build-ui.ts"), "utf8");
  expect(buildUi).not.toMatch(/embeddedShellParser|sh-syntax|tailwindcss|Bun\.spawn/);
}

/** P01 exercises the installed wrapper with only the managed CLI bundle available. */
function checkStandaloneVerification(bundlePath: string, bundle: string) {
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(bundle).map(({ path }) => path);
  expect(imports.filter((path) => /preact|mdast|micromark|tailwind|daisyui/.test(path))).toEqual([]);
  expect(bundle).not.toContain("Forge UI listening on");
  expect(bundle).not.toContain("forge-kit 设计与架构档案");
  const s = sandbox(bundlePath);
  try {
    s.fresh();
    const release = join(s.root, "release");
    expect(readdirSync(join(release, "dist"))).toEqual(["cli.js"]);
    expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe("0.13.11");
    expect(digest(join(s.work, ".workbench/bin/cli.js"))).toBe(digest(bundlePath));
    rmSync(release, { recursive: true });
    expect(s.ok([s.forge, "verify", "--help"])).toContain("--isolated");
    expect(s.ok([s.forge, "instance", "contract", "verification"])).toContain("prepare");
  } finally {
    s.cleanup();
  }
}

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
    expect(guidance).toMatch(/standard.*并行派发必需角色.*无必需角色时选择一个适用角色/);
    expect(guidance).toMatch(/partitioned.*Root 只派一个只读 `review-controller`/);
    for (const scope of ["2–4 个 Lane", "15–25 个手写文件", "按符号或职责划分", "槽位不足时分批覆盖"]) {
      expect(guidance).toContain(scope);
    }
    expect(guidance).toMatch(/按批并行派发全局.*reviewer-business.*reviewer-comments.*reviewer-quality/);
    expect(guidance).toMatch(/独立上下文和固定范围.*一跳邻域.*跨片线索交 controller/);
    expect(guidance).toMatch(/Verification & Synthesis Pass.*反证.*合并同因意见.*剔除误报、纯风格及已有问题/);
    expect(guidance).toMatch(/唯一综合报告.*影响、可达条件、风险、候选取舍、覆盖缺口.*incomplete/);
    expect(guidance).toContain("review-lanes/<head>/<controller-uuid>/<round>/");
    expect(guidance).toMatch(/清单绑定 task、repo、branch、freeze_seq、base\/head.*父子 UUID/);
    expect(guidance).toMatch(/全局角色登记各自 UUID.*quality 登记.*controller UUID.*全部质量 worker UUID/);
    expect(guidance).toMatch(/Lane 原稿只作为候选证据.*覆盖默认模型或 effort 时按实际生效值登记/);
    expect(guidance).toMatch(/followup_task.*原会话.*按原 UUID 唤回 controller.*全局会话和 Lane/);
    expect(guidance).toMatch(/复核增量、历史未决和跨片影响.*原生 UUID 登记/);
    expect(guidance).toMatch(/必要会话无法恢复或规格 amend.*独立上下文重新派发.*全审任务基线至候选/);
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
