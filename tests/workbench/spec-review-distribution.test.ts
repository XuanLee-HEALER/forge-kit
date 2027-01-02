import { expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { planSkill, readCoreSkill } from "../../src/assets/skills";
import { loadModelsConfig, reviewRoleModel } from "../../src/workbench/models-config";
import { currentVersion } from "../helpers/current-version";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

const review = ".agents/skills/review";
const framework = `${review}/references/spec-review-framework.md`;
const security = `${review}/references/security-rubric.md`;
const lockPath = ".workbench/kit-lock.json";
const configPath = ".workbench/workbench.yaml";
const modelsPath = ".workbench/models.toml";
const roles = ["reviewer", "reviewer-security"];
const assets = [
  framework,
  security,
  ...roles.map((name) => `.codex/agents/${name}.toml`),
  ...["feature", "review", "ship"].map((name) => `.agents/skills/${name}/SKILL.md`),
];
const privateFiles = [configPath, modelsPath, "AGENTS.local.md", ".codex/agents/local-fixture.toml"];
const read = (s: Sandbox, path: string) => readFileSync(join(s.work, path));
const lock = (s: Sandbox) => JSON.parse(s.read(lockPath));
const snapshot = (s: Sandbox, paths: string[]) => paths.map((path) => read(s, path));
const sync = (s: Sandbox, source: string) => s.ok([source, "sync", "--no-ui-register", s.work]);

function doctor(s: Sandbox) {
  const result = s.run([s.forge, "doctor", "--json", s.work]);
  const report = JSON.parse(result.out);
  expect(result.code, JSON.stringify(report.issues).replaceAll(s.root, "<fixture>")).toBe(0);
  expect(report.ok).toBe(true);
  expect(report.issues.filter((issue: { level: string }) => issue.level === "error")).toEqual([]);
}

function projection(s: Sandbox, source: string) {
  const record = lock(s);
  const models = loadModelsConfig(s.work);
  expect(record.kit_version).toBe(currentVersion);
  expect(Buffer.byteLength(s.read("AGENTS.md"), "utf8")).toBeLessThan(8000);
  const projected = assets.map((path) => {
    const actual = s.read(path);
    const expected = readFileSync(join(dirname(dirname(source)), "core", path), "utf8");
    expect(actual, path).not.toMatch(/\{\{[A-Z0-9_-]+\}\}/);
    expect(record.managed_files[path], path).toBe(digest(join(s.work, path)));
    if (path.endsWith(".toml")) {
      const role = Bun.TOML.parse(actual) as { developer_instructions: string };
      const template = Bun.TOML.parse(expected) as { developer_instructions: string };
      const name = path.split("/").at(-1)!.replace(".toml", "");
      const tier = name === "reviewer" ? models.tiers.deep : reviewRoleModel(models, "security");
      expect(role).toMatchObject({
        name,
        model: tier.model,
        model_reasoning_effort: tier.effort,
        sandbox_mode: "read-only",
        developer_instructions: template.developer_instructions,
      });
    } else expect(actual, path).toBe(expected);
    return [path, record.managed_files[path]];
  });
  doctor(s);
  return projected;
}

test("I01/I02 fresh and historical installations converge, retain private settings and repeat sync", () => {
  const fresh = sandbox();
  const upgraded = sandbox();
  try {
    const source = releaseCLI(fresh);
    const old = join(historicalKit(upgraded, "0.7.3"), "bin/forge");
    expect(JSON.parse(upgraded.ok([old, "init", upgraded.work])).lock.kit_version).toBe("0.7.3");
    expect(existsSync(join(upgraded.work, framework))).toBe(false);
    const retained = `${review}/references/risk-rubric.md`;
    expect(existsSync(join(upgraded.work, retained))).toBe(true);
    fresh.ok([source, "init", fresh.work]);
    const freshInitProjection = projection(fresh, source);
    for (const s of [fresh, upgraded]) {
      s.privateFile(configPath, stringify({ ...parse(s.read(configPath)), name: "fixture" }));
      s.privateFile(modelsPath, fresh.read(modelsPath));
      s.privateFile("AGENTS.local.md", "# Fixture local guidance\n");
      s.privateFile(
        ".codex/agents/local-fixture.toml",
        'name = "local-fixture"\ndescription = "Fixture role"\ndeveloper_instructions = "Local fixture guidance"\n',
      );
    }
    const baselines = [fresh, upgraded].map((s) => snapshot(s, privateFiles));
    sync(fresh, source);
    sync(upgraded, source);
    const expected = projection(fresh, source);
    expect(expected).toEqual(freshInitProjection);
    expect(projection(upgraded, source)).toEqual(expected);
    for (const [index, s] of [fresh, upgraded].entries()) {
      expect(existsSync(join(s.work, retained))).toBe(true);
      for (let i = 0; i < 2; i++) {
        sync(s, source);
        expect(projection(s, source)).toEqual(expected);
        expect(snapshot(s, privateFiles)).toEqual(baselines[index]!);
      }
    }

    // Inspect both sources before the installer combines them into its Map.
    const manifest = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8")) as {
      managed: { copied_files: string[]; rendered_files: string[]; agent_files: string[] };
    };
    const declared = [
      ...manifest.managed.copied_files,
      ...manifest.managed.rendered_files,
      ...manifest.managed.agent_files.map((name) => `.codex/agents/${name}`),
    ];
    const plans = ["feature", "review", "ship"].flatMap((id) =>
      [...planSkill(fresh.work, id, readCoreSkill(kit, id)).files.keys()].map(
        (path) => `.agents/skills/${id}/${path}`,
      ),
    );
    for (const path of assets) {
      expect(declared.filter((entry) => entry === path).length).toBeLessThanOrEqual(1);
      expect(plans.filter((entry) => entry === path).length).toBeLessThanOrEqual(1);
      expect(plans.includes(path) || declared.includes(path), path).toBe(true);
    }
    expect(plans).toContain(security);
    const installPlan = readFileSync(join(kit, "src/workbench-ops/install-plan.ts"), "utf8");
    // Copied assets may fallback for overrides, but only when the selected skill did not own them.
    expect(installPlan).toMatch(
      /for \(const rel of manifest\.managed\.copied_files\) \{\s*if \(!assets\.has\(rel\)\)/,
    );
  } finally {
    fresh.cleanup();
    upgraded.cleanup();
    expect(existsSync(fresh.root)).toBe(false);
    expect(existsSync(upgraded.root)).toBe(false);
  }
}, 60_000);

test("I03 edited specification framework is diagnosed and recovered without losing local content", () => {
  const s = sandbox();
  try {
    const source = releaseCLI(s);
    s.ok([source, "init", s.work]);
    const baseline = read(s, framework);
    const edited = "Local fixture review guidance.\n";
    s.privateFile(framework, edited);
    const drift = s.run([s.forge, "doctor", "--json", s.work]);
    expect(drift.code).toBe(1);
    expect(JSON.parse(drift.out)).toMatchObject({ ok: false });
    expect(JSON.parse(drift.out).issues).toContainEqual(
      expect.objectContaining({
        level: "error",
        check: "projection",
        message: expect.stringContaining(framework),
      }),
    );
    const conflict = s.run([source, "sync", s.work]);
    expect(conflict.code).toBe(1);
    expect(conflict.out + conflict.err).toContain(framework);
    expect(s.read(framework)).toBe(edited);
    const backup = ".workbench/local-framework-backup.md";
    renameSync(join(s.work, framework), join(s.work, backup));
    sync(s, source);
    expect(read(s, framework)).toEqual(baseline);
    expect(s.read(backup)).toBe(edited);
    expect(lock(s).managed_files[framework]).toBe(digest(join(s.work, framework)));
    doctor(s);

    // A normal fixture link is rejected by the existing managed-path contract.
    const sentinel = join(s.root, "unchanged-fixture.md");
    const bytes = "Fixture outside the workbench.\n";
    writeFileSync(sentinel, bytes);
    const installed = join(s.work, framework);
    unlinkSync(installed);
    symlinkSync(sentinel, installed);
    const refusal = s.run([source, "sync", s.work]);
    expect(refusal.code).toBe(1);
    expect(refusal.out + refusal.err).toMatch(/Ownership conflict|Symlink in managed path/i);
    expect(refusal.out + refusal.err).toContain(framework);
    expect(readFileSync(sentinel, "utf8")).toBe(bytes);
    unlinkSync(installed);
    sync(s, source);
    expect(read(s, framework)).toEqual(baseline);
    expect(readFileSync(sentinel, "utf8")).toBe(bytes);
    doctor(s);
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 30_000);

test("I04 review append and prepend reject only conflicting resources and retain installed bytes", () => {
  const s = sandbox();
  try {
    const source = releaseCLI(s);
    s.ok([source, "init", s.work]);
    const config = s.read(configPath);
    const original = read(s, security);
    const local = ".workbench/local-review";
    const guide = `${local}/guide.md`;
    const protectedPaths = [
      security,
      `${review}/SKILL.md`,
      lockPath,
      guide,
      `${local}/references/security-rubric.md`,
    ];
    const configure = (mode: "append" | "prepend") => {
      const value = parse(config);
      value.extensions = { ...value.extensions, skills: { review: { [mode]: guide } } };
      s.privateFile(configPath, stringify(value));
    };
    for (const mode of ["append", "prepend"] as const) {
      s.privateFile(guide, "[Local review](references/local.md)\n");
      s.privateFile(`${local}/references/local.md`, "Fixture additional resource.\n");
      configure(mode);
      for (let i = 0; i < 2; i++) {
        sync(s, source);
        expect(s.read(`${review}/references/local.md`)).toBe("Fixture additional resource.\n");
        expect(lock(s).skill_customizations.review).toMatchObject({ mode, source: guide });
        expect(read(s, security)).toEqual(original);
        doctor(s);
      }
      s.privateFile(configPath, config);
      sync(s, source);
      s.privateFile(guide, "[Conflicting rubric](references/security-rubric.md)\n");
      s.privateFile(`${local}/references/security-rubric.md`, "Fixture conflicting resource.\n");
      configure(mode);
      const before = snapshot(s, protectedPaths);
      const failure = s.run([source, "sync", s.work]);
      expect(failure.code).toBe(1);
      expect(failure.out + failure.err).toMatch(/resource collision at references\/security-rubric\.md/);
      expect(snapshot(s, protectedPaths)).toEqual(before);
      s.privateFile(configPath, config);
      sync(s, source);
      expect(read(s, security)).toEqual(original);
      expect(lock(s).managed_files[security]).toBe(digest(join(s.work, security)));
      doctor(s);
    }
    const override = `${local}/override`;
    const localSecurity = "Fixture override defensive rubric.\n";
    s.privateFile(
      `${override}/SKILL.md`,
      "---\nname: review\ndescription: Fixture review\n---\n[Local security](references/security-rubric.md)\n",
    );
    s.privateFile(`${override}/references/security-rubric.md`, localSecurity);
    const value = parse(config);
    value.extensions = { ...value.extensions, skills: { review: override } };
    s.privateFile(configPath, stringify(value));
    for (let i = 0; i < 2; i++) {
      sync(s, source);
      expect(s.read(security)).toBe(localSecurity);
      expect(lock(s).managed_files[security]).toBe(digest(join(s.work, security)));
      expect(lock(s).skill_customizations.review).toMatchObject({
        mode: "override",
        resources: { "references/security-rubric.md": lock(s).managed_files[security] },
      });
      expect(s.read(framework)).toBe(readFileSync(join(kit, "core", framework), "utf8"));
      expect(lock(s).managed_files[framework]).toBe(digest(join(s.work, framework)));
      doctor(s);
    }
  } finally {
    s.cleanup();
    expect(existsSync(s.root)).toBe(false);
  }
}, 60_000);
