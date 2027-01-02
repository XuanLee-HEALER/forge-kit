import { expect, test } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { selectAffectedTests } from "../../scripts/test-affected";
import { kit, sandbox } from "../helpers/sandbox";
import { summary, waitFor, withSuite } from "./test-suite-fixture";

const entry = "bun scripts/test-affected.ts";
const first = "tests/first.test.ts";
const second = "tests/深 处.test.ts";
const sentinel = "tests/unrelated.test.ts";
const manifestPath = "FORGE_VERIFY_CHANGED_FILES_FILE";

function copySelector(work: string) {
  for (const path of [
    "scripts/test-affected.ts",
    "scripts/test-affected-domains.ts",
    "src/git/changed-paths.ts",
    "src/git/git.ts",
    "src/shared/read-observer.ts",
  ]) {
    const target = join(work, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(kit, path), target);
  }
  mkdirSync(join(work, "node_modules"), { recursive: true });
  for (const dependency of ["commander", "typescript"]) {
    if (!Bun.file(join(work, "node_modules", dependency, "package.json")).size)
      symlinkSync(join(kit, "node_modules", dependency), join(work, "node_modules", dependency));
  }
}

/** Keep the public selector and capture the exact file list it hands to the runner. */
function selectorFixture() {
  const s = sandbox();
  const trace = join(s.root, "runner-log");
  try {
    s.env.AFFECTED_TRACE = trace;
    const scripts = JSON.parse(readFileSync(join(kit, "package.json"), "utf8")).scripts;
    expect(scripts["test:affected"]).toBe(entry);
    const manifest = (fields?: object) =>
      s.privateFile("package.json", JSON.stringify({ version: "1.0.0", scripts, ...fields }));
    manifest();
    s.privateFile(
      "scripts/test-all.ts",
      `import { appendFileSync } from "node:fs";
appendFileSync(process.env.AFFECTED_TRACE, JSON.stringify(process.argv.slice(2)) + "\\n");
process.exitCode = Number(process.env.AFFECTED_RUNNER_EXIT ?? 0);`,
    );
    copySelector(s.work);
    s.git(s.work, "init", "-q");
    s.privateFile(".git/info/exclude", "/node_modules/\n");
    s.git(s.work, "config", "user.name", "Fixture");
    s.git(s.work, "config", "user.email", "fixture@example.invalid");
    const commit = () => {
      s.git(s.work, "add", "--all");
      s.git(s.work, "commit", "-qm", "fixture tree");
      return s.git(s.work, "rev-parse", "HEAD").trim();
    };
    return {
      ...s,
      manifest,
      commit,
      runAffected(...args: string[]) {
        return this.captureAffected([process.execPath, "run", "test:affected", ...args]);
      },
      captureAffected(command: string[]) {
        rmSync(trace, { force: true });
        const result = s.run(command);
        const calls = Bun.file(trace).size
          ? readFileSync(trace, "utf8")
              .trimEnd()
              .split("\n")
              .map((line) => JSON.parse(line) as string[])
          : [];
        return { ...result, calls, output: result.out + result.err };
      },
    };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

type Selector = ReturnType<typeof selectorFixture>;

function withSelector(run: (fixture: Selector) => void) {
  const fixture = selectorFixture();
  try {
    run(fixture);
  } finally {
    fixture.cleanup();
  }
}

function changed(...paths: string[]) {
  return paths.flatMap((path) => ["--changed-file", path]);
}

function expectSelected(result: ReturnType<Selector["runAffected"]>, files: string[]) {
  expect(result.code, result.output).toBe(0);
  expect(result.calls, result.output).toEqual([files]);
}

function expectZero(result: ReturnType<Selector["runAffected"]>) {
  expect(result.code, result.output).toBe(0);
  expect(result.out).toContain("0 affected test files");
  expect(result.calls).toEqual([]);
}

test("S01 selects committed trees, repeated explicit paths, or the Core manifest in that order", () => {
  withSelector((fixture) => {
    for (const file of [first, second, sentinel]) fixture.privateFile(file, "// initial\n");
    const base = fixture.commit();
    fixture.privateFile(first, "// changed in head\n");
    const head = fixture.commit();
    fixture.env[manifestPath] = join(fixture.root, "fixture-paths");
    writeFileSync(fixture.env[manifestPath], second + "\n");

    expectSelected(fixture.runAffected("--base", base, "--head", head), [first]);
    expectSelected(fixture.runAffected(...changed(sentinel, first, sentinel)), [first, sentinel]);
    expectSelected(fixture.runAffected(), [second]);
  });
});

test("S01 rejects incomplete or conflicting explicit sources before invoking the runner", () => {
  withSelector((fixture) => {
    fixture.privateFile(first, "// probe");
    const sha = fixture.commit();
    fixture.env[manifestPath] = fixture.privateFile("fixture-paths", first + "\n");
    for (const args of [
      ["--base", sha],
      ["--head", sha],
      ["--base"],
      ["--head"],
      ["--changed-file"],
      ["--base", sha, "--head", sha, ...changed(first)],
    ]) {
      const result = fixture.runAffected(...args);
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(/--base|--head|--changed-file/);
      expect(result.calls).toEqual([]);
    }
  });
});

test("S01 diagnoses unavailable inputs, invokes full selection, and preserves its exit status", () => {
  withSelector((fixture) => {
    fixture.privateFile(first, "// probe");
    fixture.privateFile(sentinel, "// leaves static selection to prove");
    const head = fixture.commit();
    fixture.env.AFFECTED_RUNNER_EXIT = "23";
    const expectFallback = (result: ReturnType<Selector["runAffected"]>, reason: RegExp) => {
      expect(result.code, result.output).toBe(23);
      expect(result.output).toMatch(reason);
      expect(result.calls).toEqual([[]]);
    };

    expectFallback(fixture.runAffected(), /source|input|FORGE_VERIFY_CHANGED_FILES_FILE|来源|输入|清单/i);
    fixture.env[manifestPath] = join(fixture.root, "missing-manifest");
    expectFallback(fixture.runAffected(), /read|ENOENT|missing-manifest|读取/i);
    expectFallback(
      fixture.runAffected("--base", "1".repeat(40), "--head", head),
      /git|base|bad object|基线/i,
    );
    const invalidSource = fixture.privateFile("src/unreadable.ts", "");
    writeFileSync(invalidSource, Buffer.from([0xff]));
    fixture.commit();
    expectFallback(fixture.runAffected(...changed(first)), /unreadable\.ts|analy[sz]|分析/i);
    fixture.privateFile("src/unreadable.ts", "// readable again");
    fixture.commit();
    fixture.env[manifestPath] = fixture.privateFile("empty-manifest", "");
    expectZero(fixture.runAffected());
  });
});

test("S02 follows surviving static consumers of changes, deletions and cross-directory renames", () => {
  withSelector((fixture) => {
    for (const [file, source] of Object.entries({
      "src/feature/ref.ts": "export const marker = 1;",
      "src/unused/ref.ts": "export const marker = 2;",
      "src/gone/index.ts": "export const gone = 3;",
      "src/old/rename.ts": "export const renamed = 'one unchanged renamed source';",
      "scripts/bridge/index.ts": "export * from '../../src/feature/ref.ts'; import '../../ui/top';",
      "ui/top.tsx": "import '../scripts/bridge'; export const view = <div />;",
      "tests/support.ts": "export * from '../scripts/bridge';",
      "tests/direct.test.ts": "import '../src/feature/ref';",
      "tests/transitive.test.ts": "import './support'; import '../ui/top';",
      "tests/gone-consumer.test.ts": "import '../src/gone';",
      "tests/rename-consumer.test.ts": "import '../src/old/rename';",
      "tests/deleted.test.ts": "import '../src/feature/ref';",
      "tests/edited.test.ts": "// before",
      "tests/same-name.test.ts": "import '../src/unused/ref';",
      [sentinel]: "// unrelated",
    }))
      fixture.privateFile(file, source);

    const base = fixture.commit();
    fixture.privateFile("src/feature/ref.ts", "export const marker = 10;");
    fixture.privateFile("tests/edited.test.ts", "// after");
    fixture.privateFile("tests/added.test.ts", "// new");
    fixture.privateFile("src/new/rename.ts", "");
    renameSync(join(fixture.work, "src/old/rename.ts"), join(fixture.work, "src/new/rename.ts"));
    rmSync(join(fixture.work, "src/gone/index.ts"));
    rmSync(join(fixture.work, "tests/deleted.test.ts"));
    const head = fixture.commit();
    const files = [
      "tests/added.test.ts",
      "tests/direct.test.ts",
      "tests/edited.test.ts",
      "tests/gone-consumer.test.ts",
      "tests/rename-consumer.test.ts",
      "tests/transitive.test.ts",
    ];
    expectSelected(fixture.runAffected("--base", base, "--head", head), files);
    expectSelected(fixture.runAffected("--base", base, "--head", head), files);
  });
});

const domains = [
  ["src/guard", ["guard", "hooks"]],
  ["src/workbench", ["instance", "workbench"]],
  ["src/verify", ["verify"]],
  ["src/ledger", ["audit", "ledger"]],
  ["src/ship", ["ship"]],
  ["src/ui", ["ui"]],
  ["ui", ["ui"]],
  ["src/cli", ["cli"]],
  ["src/git", ["git"]],
  ["src/rt", ["rt"]],
  ["core", ["upgrade", "workbench"]],
] as const;
const domainTest = (domain: string) => "tests/" + domain + "/deep/nested/probe.test.ts";

test("S03 selects the exact transitive domain union alongside ordinary static consumers", () => {
  withSelector((fixture) => {
    for (const [domain, targets] of domains) {
      fixture.privateFile(domain + "/deep/nested/probe.ts", "// implicit");
      fixture.privateFile(domain + "-other/deep/nested/probe.ts", "// prefix only");
      for (const target of targets) fixture.privateFile(domainTest(target), "// probe");
    }
    fixture.privateFile(domainTest("guard-other"), "// prefix only");
    fixture.privateFile("src/independent.ts", "export const marker = 1;");
    fixture.privateFile("tests/static.test.ts", "import '../src/independent';");
    fixture.privateFile(domainTest("audit"), "import '../../../../src/independent';");
    fixture.privateFile(sentinel, "// unrelated");
    fixture.commit();

    for (const [domain, targets] of domains) {
      expectSelected(
        fixture.runAffected(...changed(domain + "/deep/nested/probe.ts")),
        targets.map(domainTest),
      );
      expectZero(fixture.runAffected(...changed(domain + "-other/deep/nested/probe.ts")));
    }
    expectSelected(
      fixture.runAffected(
        ...changed("src/ledger/deep/nested/probe.ts", "src/ship/deep/nested/probe.ts", "src/independent.ts"),
      ),
      [domainTest("audit"), domainTest("ledger"), domainTest("ship"), "tests/static.test.ts"],
    );
  });
});

test("R01 affected domains include the independently split test files", () => {
  for (const [source, files] of [
    [
      "src/apply/scan.ts",
      [
        "tests/apply/live-map.test.ts",
        "tests/apply/live-map-probe.test.ts",
        "tests/apply/live-map-doctor.test.ts",
        "tests/apply/live-map-contract.test.ts",
      ],
    ],
    [
      "src/workbench/config.ts",
      [
        "tests/instance/installation.test.ts",
        "tests/instance/portable-installation.test.ts",
        "tests/instance/root-task-installation.test.ts",
        "tests/instance/skill-release-installation.test.ts",
      ],
    ],
  ] as const) {
    const selected = selectAffectedTests(kit, { paths: [source] });
    expect("files" in selected).toBe(true);
    if ("files" in selected) for (const file of files) expect(selected.files).toContain(file);
  }
});

test("S04 infrastructure changes force the full runner, even with a local hit", () => {
  withSelector((fixture) => {
    fixture.privateFile(first, "// local hit");
    fixture.privateFile(sentinel, "// must remain eligible during full selection");
    fixture.commit();
    for (const path of [
      "bun.lock",
      "bunfig.toml",
      "tests/helpers/test-preload.ts",
      "scripts/test-environment.ts",
      "tsconfig.json",
      "biome.json",
      "scripts/test-all.ts",
      "scripts/test-suite-plan.ts",
      "scripts/test-suite-scheduling.ts",
      "scripts/test-affected.ts",
      "scripts/build.ts",
      "scripts/check-version.ts",
      "scripts/build-shell-parser.ts",
      ".gitignore",
      "justfile",
      "bin/forge",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
      ".github/actions/setup-tools/action.yml",
      ".github/actions/prepare-fixtures/action.yml",
      ".github/actions/restore-fixtures/action.yml",
      ".github/actions/prepare-tests/action.yml",
    ])
      expectSelected(fixture.runAffected(...changed(path, first)), []);
  });
});

test("S04 uses both manifests to distinguish version bumps from other package changes", () => {
  withSelector((fixture) => {
    fixture.privateFile("kit.toml", '[kit]\nversion = "1.0.0"\n');
    fixture.privateFile("tests/kit.test.ts", "import '../kit.toml';");
    fixture.privateFile("tests/package.test.ts", "import '../package.json';");
    fixture.privateFile("tests/version.test.ts", "// asserts the version");
    fixture.privateFile(sentinel, "// unrelated");
    let base = fixture.commit();
    const missingBase = fixture.runAffected(...changed("package.json"));
    expectSelected(missingBase, []);
    expect(missingBase.output).toMatch(/base|基线/i);

    fixture.manifest({ version: "1.0.1" });
    fixture.privateFile("tests/version.test.ts", "// updated version assertion");
    let head = fixture.commit();
    expectSelected(fixture.runAffected("--base", base, "--head", head), [
      "tests/package.test.ts",
      "tests/version.test.ts",
    ]);

    base = head;
    fixture.privateFile("kit.toml", '[kit]\nversion = "1.0.1"\n');
    fixture.privateFile("tests/version.test.ts", "// updated kit version assertion");
    head = fixture.commit();
    expectSelected(fixture.runAffected("--base", base, "--head", head), [
      "tests/kit.test.ts",
      "tests/version.test.ts",
    ]);

    for (const update of [
      { dependencies: { example: "1.0.0" } },
      { scripts: { "test:affected": entry, "test:all": "bun scripts/test-all.ts", example: "true" } },
      { description: "a non-version change" },
    ]) {
      base = head;
      fixture.manifest({ version: "1.0.1", ...update });
      head = fixture.commit();
      expectSelected(fixture.runAffected("--base", base, "--head", head), []);
    }
  });
});

const changelogConsumers = [
  "tests/rex/docs.test.ts",
  "tests/workbench/project-infra.test.ts",
  "tests/workbench/public-docs-contract.test.ts",
];
const bookConsumers = [
  "tests/apply/live-map-contract.test.ts",
  "tests/instance/delegated-skill-roles.test.ts",
  "tests/instance/extension-contracts.test.ts",
  // Portable installation traverses every packed file, including the generated book.
  "tests/instance/portable-installation.test.ts",
  "tests/portable/package.test.ts",
  "tests/rex/capability-docs.test.ts",
  "tests/rex/docs.test.ts",
  "tests/rex/review-notify.test.ts",
  "tests/ui/launch.test.ts",
  "tests/ui/service-cli.test.ts",
  "tests/upgrade/review-controller-installation.test.ts",
  "tests/upgrade/verification-guidance.test.ts",
  // Installed configuration checks archive paths and all unpacked file contents.
  "tests/verify/installed-configuration.test.ts",
  "tests/workbench/default-engineering-standards.test.ts",
  "tests/workbench/distribution.test.ts",
  "tests/workbench/docs-build.test.ts",
  "tests/workbench/public-docs-contract.test.ts",
  "tests/workbench/rex-relay-docs-r1.test.ts",
  "tests/workbench/standalone-book.test.ts",
];
const docChange = "docs/src/03-control-plane/rex.md";
const bookPages = [
  "README.md",
  "00-start/installation.md",
  "00-start/quick-start.md",
  "01-foundations/workflow-philosophy.md",
  "01-foundations/git-and-codex.md",
  "01-foundations/agent-first-design.md",
  "02-workflow/ledger-and-evidence.md",
  "02-workflow/spec-and-freeze.md",
  "02-workflow/phases-subtasks-memory.md",
  "02-workflow/review-and-security.md",
  "02-workflow/partitioned-review.md",
  "02-workflow/causal-verification.md",
  "02-workflow/incremental-acceptance.md",
  "02-workflow/delivery-and-guard.md",
  "03-control-plane/workbench-and-config.md",
  "03-control-plane/observatory.md",
  "03-control-plane/rex.md",
  "04-vision/roadmap-and-closing.md",
  "99-appendix/cli-and-troubleshooting.md",
  "99-appendix/architecture-and-maintenance.md",
];
const changelogChange = "CHANGELOG.md";
const unrelatedUpgrade = "tests/upgrade/ledger-parent.test.ts";

function documentationFixture(fixture: Selector) {
  // Populate adjacent test files to detect accidental whole-domain selection.
  for (const file of new Set([
    ...changelogConsumers,
    ...bookConsumers,
    ...[...changelogConsumers, ...bookConsumers].map((file) => dirname(file) + "/unrelated.test.ts"),
    unrelatedUpgrade,
    sentinel,
  ])) {
    fixture.privateFile(file, "// probe");
  }
  fixture.commit();
}

test("S04 root changelog selects its exact consuming files", () => {
  withSelector((fixture) => {
    documentationFixture(fixture);
    expectSelected(fixture.runAffected(...changed(changelogChange)), changelogConsumers);
    expectZero(fixture.runAffected(...changed("nested/CHANGELOG.md", "CHANGELOG.md.bak")));
  });
});

test("S04 book source changes select their exact consuming files", () => {
  withSelector((fixture) => {
    documentationFixture(fixture);
    for (const page of ["SUMMARY.md", ...bookPages]) {
      expectSelected(fixture.runAffected(...changed("docs/src/" + page)), bookConsumers);
    }
    expectZero(fixture.runAffected(...changed("docs/src-other/guide.md")));
  });
});

test("S04 committed deletion and cross-directory rename of legacy book pages retain precise selection", () => {
  withSelector((fixture) => {
    documentationFixture(fixture);
    const deletedPage = "docs/src/03-workbench/living-map.md";
    const movedPage = "docs/src/02-engine/guard-and-hooks.md";
    const target = "docs/src/02-workflow/delivery-and-guard.md";
    fixture.privateFile(deletedPage, "# Legacy map");
    fixture.privateFile(movedPage, "# Legacy guard");
    const base = fixture.commit();
    rmSync(join(fixture.work, deletedPage));
    const deletion = fixture.commit();
    expectSelected(fixture.runAffected("--base", base, "--head", deletion), bookConsumers);

    mkdirSync(dirname(join(fixture.work, target)), { recursive: true });
    renameSync(join(fixture.work, movedPage), join(fixture.work, target));
    const renamed = fixture.commit();
    expectSelected(fixture.runAffected("--base", deletion, "--head", renamed), bookConsumers);
  });
});

test("S04 documentation selections omit mapped tests absent from the checkout", () => {
  withSelector((fixture) => {
    fixture.privateFile(unrelatedUpgrade, "// unrelated");
    fixture.commit();
    expectZero(fixture.runAffected(...changed(changelogChange, docChange)));
    const surviving = "tests/rex/docs.test.ts";
    fixture.privateFile(surviving, "// shared consumer");
    fixture.commit();
    expectSelected(fixture.runAffected(...changed(changelogChange)), [surviving]);
    expectSelected(fixture.runAffected(...changed(docChange)), [surviving]);
  });
});

test("S04 mixes documentation mappings with static and Rex domain consumers", () => {
  withSelector((fixture) => {
    documentationFixture(fixture);
    const rexChange = "src/rex/ask.ts";
    const rexTest = "tests/rex/unrelated.test.ts";
    const staticTest = "tests/static.test.ts";
    fixture.privateFile(rexChange, "export const marker = 1;");
    fixture.privateFile(staticTest, "import '../src/rex/ask';");
    fixture.commit();
    expectSelected(
      fixture.runAffected(...changed(changelogChange, docChange, rexChange, docChange)),
      [...new Set([...changelogConsumers, ...bookConsumers, rexTest, staticTest])].sort(),
    );
  });
});

test("S04 real checkout documentation selections cover literal and known indirect readers", () => {
  const files = new Bun.Glob("tests/**/*.test.ts").scanSync({ cwd: kit });
  const references = [...files]
    .filter((file) => file !== "tests/verify/test-affected.test.ts")
    .map((file) => [file, readFileSync(join(kit, file), "utf8")] as const);
  for (const [path, expected, pattern] of [
    [changelogChange, changelogConsumers, /CHANGELOG\.md/],
    [docChange, bookConsumers, /docs\/src|["']docs["']\s*,\s*["']src["']/],
  ] as const) {
    const selected = selectAffectedTests(kit, { paths: [path] });
    expect("files" in selected).toBe(true);
    if (!("files" in selected)) throw new Error(selected.fullSuite);
    // Literal references are checked independently of the exact fixture sets.
    // The sets also cover dynamic readers and generated book content checks.
    for (const [file, source] of references) {
      if (pattern.test(source)) expect(selected.files, file).toContain(file);
    }
    expect(selected.files).toEqual(expected);
    expect(selected.files).not.toContain(unrelatedUpgrade);
  }
});

test("S05 documentation-only changes never invoke the full runner", () => {
  withSelector((fixture) => {
    fixture.privateFile(sentinel, "// would be called during full selection");
    fixture.privateFile("docs/guide.md", "# Guide");
    fixture.commit();
    expectZero(fixture.runAffected(...changed("docs/guide.md")));
  });
});

test("S05 uses real test:all phase and fixture rules, and returns its failure status", async () => {
  await withSuite(async (suite) => {
    const ordinary = "tests/ship/delivery.test.ts";
    const serial = "tests/ui/changes.test.ts";
    copySelector(suite.work);
    suite.privateFile(
      "package.json",
      JSON.stringify({ scripts: { "test:affected": entry, "test:all": "bun scripts/test-all.ts" } }),
    );
    suite.add(ordinary, { blocked: true, fail: true });
    suite.add(serial);
    suite.add(sentinel, { fail: true });
    const args = changed(serial, ordinary);
    const run = suite.run(args, "2", "test:affected", { FORGE_TEST_FLAKY_RETRIES: "1" });
    try {
      await waitFor(() => suite.starts().length === 2, "both ordinary shards before the serial job");
      expect(suite.starts().map(({ file }) => file)).toEqual([ordinary, ordinary]);
      expect(
        suite
          .starts()
          .map(({ shard }) => shard)
          .sort(),
      ).toEqual([0, 1]);
      expect(suite.buildCount()).toBe(1);
      expect(suite.starts().every(({ shards, bundle }) => shards === 2 && bundle === "export {};")).toBe(
        true,
      );
    } finally {
      suite.release();
    }
    const failed = await run.result();
    expect(failed.code, failed.output).toBe(1);
    expect(suite.starts().map(({ file }) => file)).toEqual([ordinary, ordinary, serial, ordinary]);
    expect(suite.starts().at(-1)).toMatchObject({ shard: 0, shards: 1 });
    expect(summary(failed.output)).toMatchObject({ pass: 1, fail: 1, workers: 2, flaky_recovered: [] });

    suite.add(ordinary);
    const retried = await suite.run(args, "2", "test:affected", { FORGE_TEST_FLAKY_RETRIES: "1" }).result();
    expect(retried.code, retried.output).toBe(0);
    expect(suite.starts().map(({ file }) => file)).toEqual([
      ordinary,
      ordinary,
      serial,
      ordinary,
      ordinary,
      ordinary,
      serial,
    ]);
    expect(summary(retried.output)).toMatchObject({ pass: 3, fail: 0, workers: 2, flaky_recovered: [] });
    expect(suite.temporaryEntries()).toEqual([suite.unrelated]);
  });
}, 20_000);

test("S01 public affected selection covers the system Git input projection consumers", () => {
  withSelector((fixture) => {
    const expected = [domainTest("git"), domainTest("ui")];
    for (const file of [...expected, sentinel]) fixture.privateFile(file, "// probe");
    const just = Bun.which("just");
    if (!just) throw new Error("just must be installed");
    symlinkSync(just, join(fixture.bin, "just"));
    fixture.privateFile("justfile", readFileSync(join(kit, "justfile"), "utf8"));
    fixture.commit();
    for (const source of ["src/git/read-worktree-inputs.ts", "src/git/read-system-inputs.ts"])
      expectSelected(fixture.captureAffected(["just", "test-affected", ...changed(source)]), expected);
    for (const source of [
      ".github/actions/setup-tools/action.yml",
      ".github/actions/prepare-fixtures/action.yml",
      ".github/actions/restore-fixtures/action.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/release.yml",
    ])
      expectSelected(fixture.captureAffected(["just", "test-affected", ...changed(source)]), []);
  });
});

test("A01/A03 local infrastructure changes select precise consumer subsets and union", () => {
  const workbench = (...names: string[]) => names.map((name) => `tests/workbench/${name}.test.ts`);
  const verify = (...names: string[]) => names.map((name) => `tests/verify/${name}.test.ts`);
  const portable = "tests/portable/package.test.ts";
  const installation = "tests/instance/portable-installation.test.ts";
  const browserDocs = "tests/ui/service-cli.test.ts";
  const historical = [
    ...verify(
      "historical-fixtures",
      "historical-fixture-releases",
      "test-suite-preparation",
      "test-suite-phases",
      "test-suite-shards",
    ),
    ...workbench("just-contract", "workflow-contract"),
  ];
  const groups = [
    [
      ["scripts/test-suite-weights.ts"],
      [
        ...verify("test-suite-plan", "test-suite-shards"),
        "tests/git/drift-parsing.test.ts",
        "tests/git/drift-review-regressions.test.ts",
      ],
    ],
    [
      ["docs/book.toml", "docs/mermaid-init.js", "docs/mermaid.min.js", "scripts/build-docs.ts"],
      [
        portable,
        browserDocs,
        ...workbench("docs-build", "public-docs-contract", "standalone-book", "distribution"),
      ],
    ],
    [
      [
        "README.md",
        "README.zh-CN.md",
        "CONTRIBUTING.md",
        "SECURITY.md",
        "LICENSE",
        "tests/fixtures/readme-81a3f2e.md",
      ],
      [
        "tests/apply/live-map-contract.test.ts",
        installation,
        portable,
        "tests/rex/docs.test.ts",
        "tests/upgrade/ledger-parent.test.ts",
        ...workbench("distribution", "project-infra", "public-docs-contract", "released-readme"),
      ],
    ],
    [
      ["scripts/install.sh", "scripts/package-portable.ts", "scripts/smoke-portable.ts"],
      [installation, portable, ...workbench("distribution", "just-contract", "workflow-contract")],
    ],
    [
      ["scripts/build-ui.ts"],
      [domainTest("ui"), browserDocs, ...workbench("distribution", "standalone-book")],
    ],
    [["scripts/clean.ts"], workbench("standalone-book", "distribution", "docs-build", "just-contract")],
    [
      [
        "scripts/prepare-historical-fixtures.ts",
        "scripts/historical-fixture-cache.ts",
        "scripts/test-with-historical-fixtures.ts",
      ],
      historical,
    ],
    [["scripts/historical-fixture-releases.ts"], [...historical, "tests/upgrade/installed-releases.test.ts"]],
  ] as const;
  withSelector((f) => {
    for (const [, files] of groups) for (const file of files) f.privateFile(file, "// probe");
    f.privateFile(sentinel, "// unrelated");
    f.commit();
    for (const [paths, files] of groups)
      for (const path of paths) expectSelected(f.runAffected(...changed(path)), [...files].sort());
    const [a, b] = groups;
    const paths = [a[0][0], b[0][0]];
    expectSelected(f.runAffected(...changed(...paths)), [...new Set([...a[1], ...b[1]])].sort());
    expectSelected(f.runAffected(...changed(...paths, "bun.lock")), []);
  });
});

test("A02 mapping changes select old and new domains and selector regressions", () => {
  withSelector((f) => {
    const mapping = "scripts/test-affected-domains.ts";
    const selector = "tests/verify/test-affected.test.ts";
    const plan = "tests/verify/test-suite-plan.test.ts";
    const reverseDomains = "tests/verify/test-affected-mapping-regressions.test.ts";
    const alwaysSelected = [plan, reverseDomains, selector];
    for (const file of [...alwaysSelected, domainTest("guard"), domainTest("hooks"), sentinel])
      f.privateFile(file, "// probe");
    const original = f.read(mapping);
    const initial = f.commit();
    const rewrite = (row: string) =>
      f.privateFile(mapping, original.replace('= [\n  [["src/rex"]', `= [\n  ${row}\n  [["src/rex"]`));
    rewrite('[["src/fixture"], ["guard"]],');
    const added = f.commit();
    expectSelected(
      f.runAffected("--base", initial, "--head", added),
      [domainTest("guard"), ...alwaysSelected].sort(),
    );
    rewrite('[["src/fixture"], ["hooks"]],');
    const modified = f.commit();
    expectSelected(
      f.runAffected("--base", added, "--head", modified),
      [domainTest("guard"), domainTest("hooks"), ...alwaysSelected].sort(),
    );
    f.privateFile(mapping, original);
    const removed = f.commit();
    expectSelected(
      f.runAffected("--base", modified, "--head", removed),
      [domainTest("hooks"), ...alwaysSelected].sort(),
    );
    rewrite('[["src/fixture"], ["missing"]],');
    const invalid = f.commit();
    expectSelected(f.runAffected("--base", removed, "--head", invalid), alwaysSelected.toSorted());

    const unavailable = selectAffectedTests(f.work, { paths: [mapping] });
    expect(unavailable).toEqual({ fullSuite: `no trusted baseline for ${mapping}` });
    f.env[manifestPath] = f.privateFile("mapping-manifest", `${mapping}\n`);
    const fallback = f.runAffected();
    expectSelected(fallback, []);
    expect(fallback.output).toContain(`no trusted baseline for ${mapping}`);
  });
});

for (const manifest of ["package.json", "kit.toml"]) {
  for (const fault of ["missing", "malformed"] as const) {
    test("S03 unsafe baseline comparison falls back with diagnostic: " + manifest + " " + fault, () => {
      withSelector((fixture) => {
        fixture.privateFile("src/example.ts", "export const example = 1;");
        fixture.privateFile(first, "import '../src/example';");
        fixture.privateFile(sentinel, "// unrelated");
        fixture.privateFile("kit.toml", '[kit]\nversion = "1.0.0"\n');
        const trusted = fixture.commit();
        if (fault === "missing") rmSync(join(fixture.work, manifest));
        else fixture.privateFile(manifest, "invalid SYNTHETIC_PRIVATE_MARKER = {");
        const base = fixture.commit();
        if (manifest === "package.json") fixture.manifest({ version: "1.0.1" });
        else fixture.privateFile(manifest, '[kit]\nversion = "1.0.1"\n');
        fixture.privateFile("src/example.ts", "export const example = 2;");
        const head = fixture.commit();
        fixture.env.AFFECTED_RUNNER_EXIT = "23";
        const missingBase = fixture.runAffected(...changed(manifest, "src/example.ts"));
        expect(missingBase.code).toBe(23);
        expect(missingBase.calls).toEqual([[]]);
        expect(missingBase.output).toContain("no trusted baseline for " + manifest);
        expect(missingBase.err).toContain("no trusted baseline for " + manifest);
        expect(missingBase.err).toContain("running test:all");
        const result = fixture.runAffected("--base", base, "--head", head);
        expect(result.code).toBe(23);
        expect(result.calls).toEqual([[]]);
        expect(result.output).toContain(manifest);
        expect(result.output).toContain("running test:all");
        expect(result.output).toMatch(fault === "missing" ? /blob|Git.*(?:exit|failed)/i : /parse|invalid/i);
        expect(result.output).not.toContain("SYNTHETIC_PRIVATE_MARKER");
        expect(result.err).toContain(manifest);
        expect(result.err).toContain("running test:all");
        expect(result.err).toMatch(fault === "missing" ? /blob|Git.*(?:exit|failed)/i : /parse|invalid/i);
        delete fixture.env.AFFECTED_RUNNER_EXIT;
        expectSelected(fixture.runAffected("--base", trusted, "--head", head), [first]);
      });
    });
  }
}
