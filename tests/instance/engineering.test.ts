import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { bootstrap, kit, sandbox } from "../helpers/sandbox";
import { baselineRules, engineeringReference } from "./engineering-baseline";

const configPath = ".workbench/workbench.yaml";
type Rule = { id: string; rule: string; source: string; enabled?: boolean };
type Value = { invariants: Rule[]; preferences: Rule[] };
type Item = { kind: string; id: string; source: string; value: Value };
const defaultValue = {
  invariants: Object.entries(baselineRules)
    .filter(([id]) => id.startsWith("EI"))
    .map(([id, rule]) => ({ id, rule, source: "default" })),
  preferences: Object.entries(baselineRules)
    .filter(([id]) => id.startsWith("IP"))
    .map(([id, rule]) => ({ id, rule, source: "default", enabled: true })),
};
const globalInvariant = { id: "Team-invariant", rule: "Preserve local fixture records." };
const rootInvariant = { id: "Root-invariant", rule: "Keep the root fixture marker intact." };
const globalPreference = { id: "Team_preference", rule: "Prefer concise fixture documentation." };
const preferenceRewrite = { id: "IP-01", rule: "Prefer a direct implementation for fixture operations." };
const globalConfig = {
  invariants: [globalInvariant],
  preferences: [{ id: "IP-05", disabled: true }, preferenceRewrite, globalPreference],
};
const rootConfig = {
  ...globalConfig,
  repos: { ".": { invariants: [rootInvariant], preferences: [{ id: "IP-05", disabled: false }] } },
};
const workbenchRule = (rule: { id: string; rule: string }) => ({ ...rule, source: "workbench" });
const workbenchPreference = (rule: { id: string; rule: string }) => ({
  ...workbenchRule(rule),
  enabled: true,
});
function preference(id: keyof typeof baselineRules, enabled: boolean) {
  return { id, rule: baselineRules[id], source: "workbench", enabled };
}
function replacePreferences(value: Value, ...replacements: Rule[]): Value {
  return {
    ...value,
    preferences: [
      ...value.preferences.filter(({ id }) => !replacements.some((rule) => rule.id === id)),
      ...replacements,
    ],
  };
}
const globalValue = replacePreferences(
  { ...defaultValue, invariants: [...defaultValue.invariants, workbenchRule(globalInvariant)] },
  preference("IP-05", false),
  workbenchPreference(preferenceRewrite),
  workbenchPreference(globalPreference),
);
const rootValue = replacePreferences(
  { ...globalValue, invariants: [...globalValue.invariants, workbenchRule(rootInvariant)] },
  preference("IP-05", true),
);
function equalRules(actual: Value, expected: Value) {
  for (const key of ["invariants", "preferences"] as const) {
    expect(actual[key]).toHaveLength(expected[key].length);
    expect(new Set(actual[key].map((rule) => rule.id)).size).toBe(expected[key].length);
    expect(actual[key]).toEqual(expect.arrayContaining(expected[key]));
  }
}

function fixture(run: (f: ReturnType<typeof initialize>) => void) {
  const s = sandbox();
  try {
    run(initialize(s));
  } finally {
    s.cleanup();
  }
}
function initialize(s: ReturnType<typeof sandbox>) {
  for (const dir of [s.work, join(s.work, "sample")]) {
    mkdirSync(dir, { recursive: true });
    s.git(dir, "init", "-b", "main");
    s.git(
      dir,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-m",
      "Initial fixture",
    );
  }
  s.ok([bootstrap, "init", s.work, "--no-ui-register"]);
  for (const repo of [".", "sample"]) {
    expect(JSON.parse(s.ok([s.forge, "add-repo", repo, "--workbench", "."])).registered).toBe(true);
  }
  const config = parse(s.read(configPath));
  function save(engineering?: unknown) {
    const next = structuredClone(config);
    if (engineering !== undefined) (next.extensions ??= {}).engineering = engineering;
    s.privateFile(configPath, stringify(next));
  }
  const call = (...args: string[]) => s.run([s.forge, ...args]);
  const ok = (...args: string[]) => s.ok([s.forge, ...args]);
  const show = (...repo: string[]) =>
    JSON.parse(ok("instance", "show", "engineering", ...repo, "--json")) as Item;
  const list = () => JSON.parse(ok("instance", "list", "--json")) as Item[];
  const doctor = () => JSON.parse(ok("doctor", ".", "--json"));
  function reject(engineering: unknown, clue: string) {
    save(engineering);
    const report = call("doctor", ".", "--json");
    expect(report.code, report.err + report.out).not.toBe(0);
    const result = JSON.parse(report.out);
    expect(result.ok).toBe(false);
    expect(result.issues).toContainEqual(
      expect.objectContaining({
        level: "error",
        check: "configuration",
        message: expect.stringContaining(clue),
      }),
    );
    const query = call("instance", "show", "engineering", "default", "--json");
    expect(query.code, query.err + query.out).not.toBe(0);
    expect(query.out).toBe("");
    expect(query.err).toContain(clue);
  }
  return { s, save, call, ok, show, list, doctor, reject };
}
function documentRules(document: string) {
  const sections = document.split(/^## /m);
  expect(sections.slice(1).map((section) => section.split("\n")[0])).toEqual([
    "Engineering Invariants",
    "Implementation Preferences",
    "Baseline Conventions",
  ]);
  const expected = [defaultValue.invariants, defaultValue.preferences];
  for (let i = 0; i < expected.length; i++) {
    const rules = [...sections[i + 1].matchAll(/^- ((?:EI|IP)-\d+) (.+)$/gm)].map(([, id, rule]) => ({
      id,
      rule,
    }));
    expect(rules).toHaveLength(expected[i].length);
    expect(new Set(rules.map(({ id }) => id)).size).toBe(expected[i].length);
    expect(rules).toEqual(expect.arrayContaining(expected[i].map(({ id, rule }) => ({ id, rule }))));
  }
  const preferencePreface = sections[2]
    .split("\n")
    .slice(1)
    .find((line) => line.trim());
  expect(preferencePreface).toMatch(/不变量与冻结规格.*优先.*直接偏离.*不.*单独阻断/);
  const baseline = sections[3];
  for (const requirement of [
    /lint/,
    /格式/,
    /命名|名称/,
    /干净检出/,
    /修复命令/,
    /顺序、错误和副作用/,
    /业务域/,
    /版本号、日期或工单号/,
    /tests\/upgrade\//,
    /正常入口/,
    /统一参数声明、错误构造和退出码/,
    /--help/,
    /退出 0/,
    /没有写入、初始化或远端调用/,
    /重复选项和透传边界/,
    /机器输出格式/,
    /错误诊断.*输出流/,
  ]) {
    expect(baseline).toMatch(requirement);
  }
}

test("C01–C02 default rule semantics, complete sections, and mutation rejection", () => {
  const document = readFileSync(join(kit, "core", engineeringReference), "utf8");
  documentRules(document);
  const ei01 = document.match(/^- EI-01 (.+)$/m)?.[1];
  for (const semantic of [
    /只有一个权威写入源/,
    /缓存、视图.*副本单向派生/,
    /禁止独立双写/,
    /多入口、多模式、预演与实跑、投影回答同一业务或状态判定/,
    /必须共享权威推导与准备主干/,
    /禁止平行复制流程再靠测试补齐/,
  ]) {
    expect(ei01).toBeDefined();
    expect(ei01!).toMatch(semantic);
  }
  for (const mutant of [
    document.replace(/^- EI-07 .*\n/m, ""),
    document.replace(/^- EI-07 .*$/m, "$&\n$&"),
    document.replace(/^- EI-07 /m, "- EI-08 "),
    document.replace(/多入口、多模式.*禁止平行复制流程再靠测试补齐。/, ""),
    document.replace(
      /必须共享权威推导与准备主干，禁止平行复制流程再靠测试补齐。/,
      "允许平行复制流程再靠测试补齐。",
    ),
    document.replace(/^- EI-01 .*$/m, "- EI-01 允许独立双写。"),
    document.replace(/^- IP-05 .*$/m, "- IP-05 必须使用继承。"),
    document.replace(/保留对调用方可见的顺序、错误和副作用。/, ""),
  ]) {
    expect(() => documentRules(mutant)).toThrow();
  }
  fixture(({ show }) => equalRules(show("default").value, defaultValue));
}, 60_000);

test(
  "C03–C04 default queries and configured scope merge preserve existing instance output",
  () =>
    fixture((f) => {
      const initialList = f.list();
      expect(initialList.map(({ kind, id, source }) => [kind, id, source])).toEqual([
        ...["verification", "delivery", "runs_cleanup"].map((kind) => [kind, "default", "core"]),
        ["stage", "ship", "core"],
        ...[
          "ready",
          "apply",
          "grill",
          "feature",
          "bugfix",
          "subtask",
          "triage",
          "review",
          "verify",
          "pr-triage",
          "ship",
        ].map((id) => ["skill", id, "core"]),
      ]);
      expect(
        initialList.filter((item) => item.kind !== "skill").map((item) => item.value as unknown),
      ).toEqual([
        {
          timeout_ms: 120000,
          fail_fast: false,
          prepare_timeout_ms: 300000,
          failure_log_retention_days: 7,
          environment: "worktree",
          prepare: [],
          stages: [],
          required_evidence: [],
          repos: {},
        },
        { endpoint: "pr", stages: ["ship"] },
        {
          extra_globs: [],
          protect_globs: [],
          warn_total_mb: 1024,
          min_dir_mb: 256,
          reclaimable_globs: [],
          allow_active_task_cleanup: false,
          keep_recent: 1,
          triggers: ["manual"],
          repos: {},
        },
        { action: "ship", options: [] },
      ]);
      for (const entry of initialList.filter((item) => item.kind === "skill")) {
        expect(f.s.read(`.agents/skills/${entry.id}/SKILL.md`)).toContain(
          (entry.value as unknown as { body: string }).body.trim(),
        );
      }
      const report = f.doctor();
      expect(report.ok).toBe(true);
      expect(report.issues).toEqual(
        [".", "sample"].map((repo) => ({
          level: "warn",
          check: "verification",
          message: `No verification stages configured for repository "${repo}". Run $apply or configure extensions.verification.repos.${repo}.stages (or extensions.verification.stages) in .workbench/workbench.yaml.`,
        })),
      );
      expect(
        report.extension_hints.map(({ extension, scope }: { extension: string; scope: string }) => [
          extension,
          scope,
        ]),
      ).toEqual([
        ...[".", "sample"].flatMap((repo) =>
          ["verification", "review", "runtime", "skill_addenda", "tech_stack"].map((kind) => [kind, repo]),
        ),
        ["runs_cleanup", "workbench"],
      ]);
      for (const repo of [[], ["default"], ["."], ["sample"]])
        equalRules(f.show(...repo).value, defaultValue);
      const missing = f.call("instance", "show", "engineering", "missing", "--json");
      expect(missing.code).not.toBe(0);
      expect(missing.out).toBe("");
      expect(missing.err).toContain("missing");
      f.save(rootConfig);
      for (const repo of [[], ["default"], ["sample"]]) equalRules(f.show(...repo).value, globalValue);
      equalRules(f.show(".").value, rootValue);
      expect(f.doctor()).toEqual(report);
      const list = f.list();
      expect(list.filter((item) => item.kind !== "engineering")).toEqual(initialList);
      const engineering = list.filter((item) => item.kind === "engineering");
      expect(engineering.map(({ id }) => id).sort()).toEqual([".", "default"]);
      for (const entry of engineering) expect(entry).toEqual(f.show(entry.id));
    }),
  60_000,
);

test(
  "C05 preference replacement and restoration preserve the inherited wording",
  () =>
    fixture((f) => {
      const override = { id: "IP-05", rule: "Prefer fixture delegation." };
      for (const operation of [
        override,
        { id: "IP-05", disabled: false },
        { ...override, disabled: false },
      ]) {
        f.save({ ...globalConfig, repos: { ".": { preferences: [operation] } } });
        const expected = "rule" in operation ? workbenchPreference(override) : preference("IP-05", true);
        equalRules(f.show(".").value, replacePreferences(globalValue, expected));
      }
      const disabled = [preferenceRewrite, globalPreference].map(({ id }) => ({ id, disabled: true }));
      f.save({ ...globalConfig, repos: { ".": { preferences: disabled } } });
      equalRules(
        f.show(".").value,
        replacePreferences(
          globalValue,
          ...[preferenceRewrite, globalPreference].map((rule) => ({
            ...workbenchRule(rule),
            enabled: false,
          })),
        ),
      );
      f.save({
        ...globalConfig,
        repos: { ".": { preferences: disabled.map(({ id }) => ({ id, disabled: false })) } },
      });
      equalRules(f.show(".").value, globalValue);
    }),
  60_000,
);

test(
  "C06–C08 invalid configuration fails atomically and recovers",
  () =>
    fixture((f) => {
      const rule = { id: "EI-01", rule: "Replacement" };
      const custom = { id: "X", rule: "Fixture" };
      const cases: [unknown, string][] = [
        [{ invariants: [rule] }, "EI-01"],
        [{ invariants: [{ ...rule, id: "ei-01" }] }, "ei-01"],
        [{ repos: { sample: { invariants: [rule] } } }, "EI-01"],
        [{ repos: { sample: { invariants: [{ ...rule, id: "ei-01" }] } } }, "ei-01"],
        [{ invariants: [{ ...custom, disabled: true }] }, "disabled"],
        [{ invariants: [{ ...custom, disabled: false }] }, "disabled"],
        [{ ...globalConfig, repos: { sample: { invariants: [globalInvariant] } } }, globalInvariant.id],
        [
          {
            ...globalConfig,
            repos: { sample: { invariants: [{ ...globalInvariant, id: "team-invariant" }] } },
          },
          "team-invariant",
        ],
        [{ invariants: [custom, custom] }, "X"],
        [{ preferences: [{ id: "unknown", disabled: true }] }, "unknown"],
        [{ preferences: [{ id: "unknown", disabled: false }] }, "unknown"],
        [{ preferences: [{ id: "IP-01", rule: "Fixture", disabled: true }] }, "disabled"],
        [
          {
            preferences: [
              { id: "IP-01", disabled: true },
              { id: "IP-01", disabled: false },
            ],
          },
          "IP-01",
        ],
        [false, "engineering"],
        [{ invariants: {} }, "invariants"],
        [{ preferences: {} }, "preferences"],
        [{ repos: [] }, "repos"],
        [{ repos: { sample: [] } }, "sample"],
        [{ invariants: [false] }, "invariants"],
        [{ invariants: [{ rule: "Fixture" }] }, "id"],
        ...[1, "-bad", "A.b", "中文", " "].map(
          (id) => [{ invariants: [{ ...custom, id }] }, "id"] as [unknown, string],
        ),
        [{ invariants: [{ id: "X" }] }, "rule"],
        ...[1, " "].map((rule) => [{ invariants: [{ ...custom, rule }] }, "rule"] as [unknown, string]),
        [{ preferences: [{ id: "IP-01", disabled: "true" }] }, "disabled"],
        [{ extra: true }, "extra"],
        [{ invariants: [{ ...custom, extra: true }] }, "extra"],
        [{ repos: { missing: {} } }, "missing"],
        [{ repos: { "./sample": {} } }, "./sample"],
      ];
      for (const [configuration, clue] of cases) {
        f.reject(configuration, clue);
        f.save(rootConfig);
        expect(f.doctor().ok).toBe(true);
        equalRules(f.show(".").value, rootValue);
      }
      for (const id of ["EI-01", "ei-01", globalInvariant.id]) {
        for (const operation of [
          { id, rule: "Replacement" },
          { id, disabled: true },
          { id, disabled: false },
        ]) {
          const configuration = { ...globalConfig, preferences: [...globalConfig.preferences, operation] };
          f.reject(configuration, id);
          f.save(rootConfig);
          expect(f.doctor().ok).toBe(true);
          equalRules(f.show().value, globalValue);
          equalRules(f.show(".").value, rootValue);
        }
      }
      f.save({
        invariants: [
          { id: "A_1-b", rule: "Fixture" },
          { id: "1", rule: "Fixture" },
        ],
        preferences: [],
        repos: {},
      });
      expect(f.doctor().ok).toBe(true);
      equalRules(f.show().value, {
        ...defaultValue,
        invariants: [
          ...defaultValue.invariants,
          ...["A_1-b", "1"].map((id) => workbenchRule({ id, rule: "Fixture" })),
        ],
      });
    }),
  120_000,
);

test(
  "C09 engineering contract example, human show, and side-effect-free help",
  () =>
    fixture((f) => {
      const contract = JSON.parse(f.ok("instance", "contract", "engineering", "--json"));
      const human = f.ok("instance", "contract", "engineering");
      for (const section of ["yaml_example", "io_protocol", "invariants"])
        expect(human).toContain(contract[section].trim());
      for (const step of contract.verify_steps) expect(human).toContain(step);
      expect(contract.verify_steps.join("\n")).toMatch(/forge doctor/);
      expect(contract.verify_steps.join("\n")).toMatch(/forge instance show engineering/);
      const example = parse(contract.yaml_example).extensions.engineering;
      expect(example.invariants.length).toBeGreaterThan(0);
      expect(example.preferences.length).toBeGreaterThan(0);
      expect(Object.keys(example.repos).length).toBeGreaterThan(0);
      expect(Object.keys(example.repos)).toEqual(["."]);
      f.save(example);
      expect(f.doctor().ok).toBe(true);
      expect(f.show(".").value.invariants).toHaveLength(9);
      f.save(rootConfig);
      for (const [scope, value] of [
        ["default", globalValue],
        [".", rootValue],
      ] as const) {
        const output = f.ok("instance", "show", "engineering", scope);
        for (const rule of [...value.invariants, ...value.preferences]) {
          expect(output).toContain(rule.id);
          expect(output).toContain(rule.rule);
          expect(output).toContain(rule.source);
        }
        for (const rule of value.preferences) {
          const start = output.indexOf(rule.id);
          const next = output.slice(start + rule.id.length).search(/(?:IP-0[1-6]|Team_preference)/);
          const entry = next < 0 ? output.slice(start) : output.slice(start, start + rule.id.length + next);
          expect(entry).toContain(rule.rule);
          expect(entry).toMatch(rule.enabled ? /enabled[^\n]*true|启用/i : /enabled[^\n]*false|禁用|关闭/i);
        }
      }
      const files = () =>
        Object.fromEntries(
          readdirSync(f.s.work, { recursive: true, encoding: "utf8" })
            .filter((path) => statSync(join(f.s.work, path)).isFile())
            .map((path) => [path, readFileSync(join(f.s.work, path)).toString("base64")]),
        );
      const before = files();
      for (const args of [[], ["contract"], ["show"]]) {
        const result = f.call("instance", ...args, "--help");
        expect(result.code, result.err).toBe(0);
        expect(result.out).toContain("engineering");
      }
      expect(files()).toEqual(before);
    }),
  60_000,
);
