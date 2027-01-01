import { currentVersion } from "../helpers/current-version";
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

const observatory = "03-control-plane/observatory.html";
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
  expect(index).toContain("ForgeKit：AI 时代的确定性开发工作流");
  expect(readFileSync(join(root, observatory), "utf8")).toContain("11. Observatory 四层观测台与成本归因");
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
  expect(archives).toEqual([`forge-kit-${currentVersion}.tgz`]);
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
  const oldChapter = join(source, "docs/src/01-foundations/obsolete.md");
  const oldScript = join(source, "docs/obsolete-resource.js");
  const summary = readFileSync(summaryPath, "utf8");
  const config = readFileSync(configPath, "utf8");
  writeFileSync(oldChapter, "# Obsolete chapter\n");
  writeFileSync(oldScript, "console.log('obsolete fixture');\n");
  writeFileSync(summaryPath, summary + "\n[Obsolete chapter](01-foundations/obsolete.md)\n");
  writeFileSync(configPath, config.replace("additional-js = [", 'additional-js = ["obsolete-resource.js", '));
  runDocsBuild(s, ["scripts/build.ts", custom], source);
  const previous = checkBook(custom).map(([path]) => path);
  const obsoleteChapter = "01-foundations/obsolete.html";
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
    ["docs/03-control-plane", (entry) => symlinkSync(outside, entry)],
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
    expect(manifest.version).toBe(currentVersion);
    expect(Object.keys(manifest.dependencies).sort()).toEqual(["commander", "sh-syntax", "yaml"]);
    expect(Object.keys(manifest.devDependencies).sort()).toEqual([
      "@base-ui/react",
      "@biomejs/biome",
      "@tailwindcss/postcss",
      "@types/bun",
      "@types/react",
      "@types/react-dom",
      "playwright-core",
      "postcss",
      "react",
      "react-dom",
      "tailwindcss",
      "typescript",
    ]);
    const lock = readFileSync(join(temp, "bun.lock"), "utf8");
    expect(lock).not.toMatch(/(?:vite|astro|daisyui|lucide-preact|mdast-util-|micromark|["/]preact["@])/);
    const resolved = Bun.JSON5.parse(lock) as {
      workspaces: Record<
        string,
        { dependencies: Record<string, string>; devDependencies: Record<string, string> }
      >;
      packages: Record<string, [string, ...unknown[]]>;
    };
    expect(resolved.workspaces[""].dependencies).toEqual(manifest.dependencies);
    expect(resolved.workspaces[""].devDependencies).toEqual(manifest.devDependencies);
    for (const [name, major] of [
      ["react", 19],
      ["react-dom", 19],
      ["tailwindcss", 4],
      ["@tailwindcss/postcss", 4],
      ["@base-ui/react", 1],
    ] as const) {
      expect(resolved.packages[name][0]).toStartWith(`${name}@${major}.`);
    }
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
      if (path === ".agents/skills/feature/SKILL.md" || path === ".agents/skills/review/SKILL.md")
        source = source.replace("FAT 联调、PR 更新暂停点或下轮 amend 前", "");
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
  expect(
    service.filter((path) =>
      /(?:^|\/)(?:react(?:-dom)?|@base-ui|tailwindcss|@tailwindcss|postcss)\//.test(path),
    ),
  ).toEqual([]);
  expect(service.some((path) => path.endsWith("src/ledger/base/read-queries.ts"))).toBe(true);
  expect(
    application.filter((path) =>
      /mdast|micromark|lucide-preact|(?:^|\/)(?:preact|tailwindcss|@tailwindcss|postcss)\//.test(path),
    ),
  ).toEqual([]);
  expect(application.some((path) => /(?:^|\/)react\//.test(path))).toBe(true);
  expect(application.some((path) => /(?:^|\/)@base-ui\/react\//.test(path))).toBe(true);
  expect(application.some((path) => path.endsWith("ui/src/icons.tsx"))).toBe(true);
  expect(
    cli.filter((path) =>
      /(?:^|\/)(?:src\/ui\/http|ui\/src|docs)\/|mdast|micromark|preact|(?:^|\/)(?:react(?:-dom)?|@base-ui|tailwindcss|@tailwindcss|postcss)\//.test(
        path,
      ),
    ),
  ).toEqual([]);
  expect(cli.some((path) => path.includes("sh-syntax"))).toBe(true);
  const buildUi = readFileSync(join(root, "scripts/build-ui.ts"), "utf8");
  expect(buildUi).not.toMatch(/embeddedShellParser|sh-syntax|vite|astro|Bun\.spawn/);
  expect(buildUi).toContain("@tailwindcss/postcss");
}

/** P01 exercises the installed wrapper with only the managed CLI bundle available. */
function checkStandaloneVerification(bundlePath: string, bundle: string) {
  const imports = new Bun.Transpiler({ loader: "js" }).scanImports(bundle).map(({ path }) => path);
  expect(
    imports.filter((path) =>
      /preact|mdast|micromark|tailwind|daisyui|(?:^|\/)(?:react(?:-dom)?|@base-ui|postcss)(?:\/|$)/.test(
        path,
      ),
    ),
  ).toEqual([]);
  expect(bundle).not.toContain("Forge UI listening on");
  expect(bundle).not.toContain("ForgeKit：AI 时代的确定性开发工作流");
  const s = sandbox(bundlePath);
  try {
    s.fresh();
    const release = join(s.root, "release");
    expect(readdirSync(join(release, "dist"))).toEqual(["cli.js"]);
    expect(JSON.parse(s.read(".workbench/kit-lock.json")).kit_version).toBe(currentVersion);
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
    expect(guidance).toMatch(
      /必要会话无法恢复或规格 amend.*角色水位已推进.*独立上下文重新派发相关角色.*实际缺口评审.*只有该角色需要全范围评审时才全审任务基线至候选/,
    );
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
    for (const id of ["grill", "feature"]) expect(skill(id).value.body).toContain(installed);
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

const triageRoot = join(kit, "core/.agents/skills/pr-triage");
const triage = () => readFileSync(join(triageRoot, "SKILL.md"), "utf8");
const playbook = () => readFileSync(join(triageRoot, "references/triage-playbook.md"), "utf8");

/** Match a set of concepts within a bounded rule, case or section. */
function containsConcepts(body: string, concepts: RegExp[]) {
  for (const concept of concepts) expect(body, concept.source).toMatch(concept);
}

test("T01 external PR decision rules precede collection and directly link the playbook", () => {
  const body = triage();
  const lines = body.trimEnd().split("\n");
  expect(lines.length).toBeGreaterThanOrEqual(45);
  expect(lines.length).toBeLessThanOrEqual(60);
  const screen = lines.slice(0, 25).join("\n");
  const rules = [...screen.matchAll(/^([1-5])\. (.+(?:\n +.+)*)$/gm)];
  expect(rules.map((rule) => rule[1])).toEqual(["1", "2", "3", "4", "5"]);
  const concepts = [
    [/严重度|标签/, /渲染|措辞/, /触发/, /后果/, /独立/],
    [/80\/20/, /L3/, /Won't-Fix/, /四关/, /Must-Fix/, /Cheap-Fix/],
    [/尽力而为/, /近似/, /缓存/, /放行/, /软/, /保证|承诺/, /硬/],
    [/窗口/, /转嫁|重试/, /跨存储/, /基线/, /Won't-Fix/, /治理/, /补丁/],
    [/自愈/, /Doc-Only/, /轻/, /Must-Fix/, /模拟/, /故障注入/, /委派/],
  ];
  for (const [index, rule] of rules.entries()) containsConcepts(rule[2]!, concepts[index]!);
  expect(body).toContain("[references/triage-playbook.md](references/triage-playbook.md)");
  expect(body).toMatch(/读[^。\n]*(?:相关章节)[^。\n]*(?:整[^。\n]*表|完整[^。\n]*表)/);
  expect(body).not.toContain("references/risk-rubric.md");
  expect(playbook().length).toBeGreaterThan(0);
});

test("T07 internal risk rubric retains four redlines, disposition and review/waiver controls", () => {
  const rubric = readFileSync(join(kit, "core/.agents/skills/review/references/risk-rubric.md"), "utf8");
  const [definitions, redlines, dispositions] = rubric.split(/^## (?:实质红线|处置)$/m);
  containsConcepts(definitions!, [
    /L1.*预期操作或常见失败/,
    /L2.*自然误操作/,
    /L3.*真实业务路径.*不可逆.*核心不变量/,
  ]);
  const redlineRules = [...redlines!.matchAll(/^([1-4])\. (.+)$/gm)];
  expect(redlineRules.map((rule) => rule[1])).toEqual(["1", "2", "3", "4"]);
  containsConcepts(redlineRules[0]![2]!, [/资金、计费、配额或权益错误/]);
  const softException = redlines!.split(/^2\. /m)[0]!;
  containsConcepts(softException, [/尽力而为/, /近似/, /缓存/, /放行/, /软/, /硬损失|实质损失/, /承诺/]);
  expect(redlineRules[1]![2]).toMatch(/真实业务路径.*冻结权限.*机密隔离核心不变量/);
  expect(redlineRules[2]![2]).toContain("持久化脏写或静默丢失");
  expect(redlineRules[3]![2]).toContain("核心流程不可自愈或大量工作成果丢失");
  containsConcepts(dispositions!, [
    /Must-Fix.*实质红线.*L3.*L1 真实缺陷.*L1、L2.*功能不变量/,
    /Cheap-Fix.*损失轻微.*局部低成本.*无需新状态或耦合/,
    /可接受风险.*罕见条件.*一次重试.*保住用户成果.*轻微 L2/,
    /证据缺口.*incomplete/,
    /Must-Fix 列为阻断.*Cheap-Fix 与可接受风险列为建议/,
    /停止叠加/,
    /闭环|转嫁/,
    /至少两条有效 blocked.*最新一条为 L3.*circuit_breaker\.triggered: true/,
    /forge ledger waiver create.*--disposition wont_fix/,
    /批准 rw-.*approve rw-.*actor=human/,
    /readiness.*review_seq.*report_sha256.*精确阻断/,
    /显式撤销.*角色水位.*失效/,
    /有效处置清单.*不得重复阻断.*更严重回归.*新问题阻断/,
    /共同 ID 非空.*reason=convergence_stalled.*stalled_issues/,
    /省略 ID.*连续至少三轮有效 blocked/,
    /同组 pass.*规格确认.*requirement.*invariant.*重置计数/,
    /test_spec.*tech_spec.*延续计数/,
  ]);
});

function playbookSection(title: string) {
  const section = playbook()
    .split(/^## /m)
    .find((part) => part.startsWith(title + "\n"));
  expect(section, title).toBeDefined();
  return section!;
}

test("T02 four decision gates and D01–D06 scenarios bind facts to outcomes", () => {
  const section = playbookSection("四关判断");
  const gates = [...section.matchAll(/^([1-4])\. (.+)$/gm)];
  expect(gates.map((gate) => gate[1])).toEqual(["1", "2", "3", "4"]);
  const concepts = [
    [/真实入口/, /频次/, /调用方|样本/, /L[123]/],
    [/实际最坏损失/, /自愈/, /承诺/, /恢复/, /硬损失/],
    [/根治/, /问题转移/, /窗口/, /重试/],
    [/架构归属/, /成本/, /副作用/, /统一治理层/],
  ];
  for (const [index, gate] of gates.entries()) containsConcepts(gate[2]!, concepts[index]!);
  expect(section).toMatch(/Must-Fix.*Cheap-Fix.*四关/);
  const cases: [string, string, RegExp[]][] = [
    [
      "D01",
      "Won't-Fix",
      [/低频/, /数据库提交确认丢失/, /尽力而为/, /独立持久化/, /无法判明/, /重试/, /治理层/],
    ],
    ["D02", "Won't-Fix", [/罕见/, /跨存储/, /基线共有/, /无实质硬损失/, /遗留.*窗口/, /转移故障/, /治理层/]],
    ["D03", "Doc-Only", [/正常重试/, /API 注释/, /更严/, /成果/, /闭环/, /实际|准确.*语义/]],
    ["D04", "Cheap-Fix", [/真实入口/, /成果保留/, /彻底闭合/, /低成本/, /无问题转移/, /副作用/]],
    [
      "D05",
      "Must-Fix",
      [
        /常见公开.*操作/,
        /L1/,
        /低频/,
        /越权/,
        /错扣费/,
        /持久化静默丢失/,
        /重试不足/,
        /根治/,
        /仅掩盖|仅禁用.*遗留/,
        /裁决/,
      ],
    ],
    ["D06", "Invalid", [/目标 HEAD/, /保护|修复/, /原触发不成立/]],
  ];
  const table = playbookSection("公开对照表");
  for (const [id, outcome, expectations] of cases) {
    const row = table.split("\n").find((line) => line.startsWith(`| ${id} `));
    expect(row, id).toBeDefined();
    const cells = row!
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    expect(cells, id).toHaveLength(5);
    expect(cells[4], id).toBe(outcome);
    containsConcepts(cells.slice(1, 4).join(" "), expectations);
  }
  containsConcepts(table, [
    /最高或最低优先级.*相同结论/,
    /D01.*错扣费.*D05/,
    /D04.*缩窗口.*重试.*D02/,
    /低频.*外部低标签.*无效补丁.*不能消除.*D05/,
    /D06.*旧行号.*缺少证据.*核验/,
  ]);
});

test("T03 and T05 first-round table, disposition, replies and separately authorized execution", () => {
  const body = triage();
  const header = body.split("\n").find((line) => line.startsWith("| # |"));
  expect(header).toBeDefined();
  const columns = header!
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  expect(columns).toHaveLength(8);
  for (const [index, concept] of [
    /#/,
    /位置.*来源/,
    /触发.*频次.*依据/,
    /实际最坏损失.*自愈/,
    /根治.*归属/,
    /成本.*副作用/,
    /建议/,
    /事实依据/,
  ].entries()) {
    expect(columns[index]).toMatch(concept);
  }
  expect(header).not.toMatch(/严重度|优先级|标签/);
  const suggestions = playbookSection("四关判断").match(/^[-] \*\*[^*]+\*\*/gm);
  expect(suggestions?.map((line) => line.replace(/^- \*\*|\*\*$/g, ""))).toEqual([
    "Must-Fix",
    "Cheap-Fix",
    "Doc-Only",
    "Won't-Fix",
    "Invalid",
  ]);
  const first = playbookSection("第一轮输出与回复");
  containsConcepts(first, [
    /逐项编号/,
    /不转述外部严重度.*渲染措辞.*不继承外部优先级/,
    /五类建议之外.*事实不足.*待核实.*缺口/,
    /两类修复.*不修.*最坏损失.*闭环.*转移.*副作用/,
    /Won't-Fix.*Invalid.*同轮.*可直接发布/,
    /频次升高.*兜底失效.*硬损失.*承诺变化.*重议/,
    /第一轮只读.*不写代码.*不外发.*全部为 Cheap-Fix.*暂停.*裁决/,
  ]);
  for (const category of ["Won't-Fix", "Doc-Only", "Invalid"]) {
    const template = first.split("\n").find((line) => line.startsWith(`- **${category}**`));
    expect(template, category).toBeDefined();
    containsConcepts(template!, [
      /感谢/,
      /<[^>]*前提[^>]*>/,
      /<[^>]*(?:事实|结果|保护|修复位置)[^>]*>/,
      /若.*<[^>]*(?:条件|证据)[^>]*>/,
      /重新|再评估/,
    ]);
  }
  const second = playbookSection("第二轮执行");
  containsConcepts(second, [
    /只执行已裁决的修改项.*外发回复单独取得授权/,
    /最多再核验一轮/,
    /仅未决高风险.*独立盲审/,
    /fork_turns="none"/,
  ]);
});

test("T04 collection uses complete review pagination and the fixed remote target", () => {
  const collection = playbookSection("采集与核验");
  containsConcepts(collection, [
    /固定仓.*PR.*目标分支.*远端 HEAD/,
    /gh pr view/,
    /gh api graphql/,
    /reviews.*reviewThreads.*comments.*pageInfo.*hasNextPage.*endCursor.*after.*直到.*false/,
    /未解决线程.*正文.*独立意见/,
    /人工或自动来源/,
    /合并重复项/,
    /覆盖范围.*终止游标/,
    /gh pr diff.*固定 HEAD.*冻结规格/,
    /本地 HEAD 不同时以 PR HEAD 为准/,
    /过时位置.*复查当前实现.*缺少规格仍可独立分诊/,
    /采集不全.*缺页.*覆盖范围.*事实不足.*待核实/,
    /缺证不能判 Invalid.*不能宣称采集完整/,
  ]);
});

test("T06 triage preserves functional and release thread responsibilities", () => {
  const body = triage();
  const second = body.split("## 第二轮")[1]!;
  containsConcepts(second, [
    /确需改实现.*功能线程.*forge ledger resume/,
    /按原风险深度.*独立评审与验证.*新远端 HEAD/,
    /未经核实.*不计为通过/,
    /forge ledger pr-sync.*ship.*重新 handoff.*见证/,
    /OPEN 任务.*forge ledger decide.*Won't-Fix/,
    /只有跳过项.*保持已有移交状态/,
    /发布线程暂停受影响批次.*交回功能线程/,
    /移交后.*实现问题或 HEAD 漂移/,
    /确认发送后才将回复贴回 PR/,
  ]);
});
