import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { kit, sandbox, type Sandbox } from "../helpers/sandbox";

const controller = ".codex/agents/review-controller.toml";
const config = ".codex/config.toml";
const lockPath = ".workbench/kit-lock.json";
const modelsPath = ".workbench/models.toml";
const effectiveEffort = "覆盖默认模型或 effort 时按实际生效值登记";

function checkInstall(s: Sandbox, model: string, effort: string) {
  expect(Bun.TOML.parse(s.read(config))).toMatchObject({
    agents: { max_threads: 8, max_depth: 2 },
  });
  expect(Bun.TOML.parse(s.read(controller))).toMatchObject({
    name: "review-controller",
    model,
    model_reasoning_effort: effort,
    sandbox_mode: "read-only",
  });
  const managed = Bun.TOML.parse(readFileSync(join(kit, "kit.toml"), "utf8")) as {
    managed: { agent_files: string[] };
  };
  expect(managed.managed.agent_files).toContain("review-controller.toml");
  expect(JSON.parse(s.read(lockPath))).toMatchObject({
    kit_version: "0.13.12",
    managed_files: { [controller]: digest(join(s.work, controller)) },
  });
  const agents = s.read("AGENTS.md");
  expect(Buffer.byteLength(agents)).toBeLessThan(8000);
  expect(agents).toContain("review-controller");
  expect(s.read(".agents/skills/review/SKILL.md")).toContain(effectiveEffort);
  expect(readFileSync(join(kit, "docs/src/02-engine/review-model.md"), "utf8")).toContain(effectiveEffort);
  expect(doctor(s)).toMatchObject({ ok: true, issues: [] });
}

function doctor(s: Sandbox, expectedCode = 0) {
  const result = s.run([s.forge, "doctor", s.work, "--json"]);
  expect(result.code, result.err).toBe(expectedCode);
  return JSON.parse(result.out);
}

test("R09 a clean install renders the review controller, quotas, and compact guidance", () => {
  const s = sandbox();
  try {
    const built = releaseCLI(s);
    expect(s.ok([built, "--version"]).trim()).toBe("0.13.12");
    s.ok([built, "init", s.work]);
    const { tiers } = Bun.TOML.parse(s.read(modelsPath)) as {
      tiers: { deep: { model: string; effort: string } };
    };
    checkInstall(s, tiers.deep.model, tiers.deep.effort);
  } finally {
    s.cleanup();
  }
}, 30_000);

test("R09 sync upgrades an older installation, preserves private settings, and repairs diagnosed drift", () => {
  const s = sandbox();
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    expect(JSON.parse(s.read(lockPath)).kit_version).toBe("0.7.6");
    expect(existsSync(join(s.work, controller))).toBe(false);

    const privateFiles = {
      [modelsPath]: '[tiers.deep]\nmodel = "fixture-deep"\neffort = "high"\n',
      "AGENTS.local.md": "# Private fixture guidance\n",
      ".codex/agents/fixture-user.toml":
        'name = "fixture-user"\ndescription = "Private fixture"\ndeveloper_instructions = "Keep fixture settings"\n',
    };
    for (const [path, content] of Object.entries(privateFiles)) s.privateFile(path, content);

    const sync = [releaseCLI(s), "sync", s.work];
    s.ok(sync);
    checkInstall(s, "fixture-deep", "high");
    const configBytes = s.read(config);
    const controllerBytes = s.read(controller);
    const lock = JSON.parse(s.read(lockPath));
    s.ok(sync);
    expect(s.read(config)).toBe(configBytes);
    expect(s.read(controller)).toBe(controllerBytes);
    expect(JSON.parse(s.read(lockPath))).toEqual({ ...lock, updated_at: expect.any(String) });
    for (const [path, content] of Object.entries(privateFiles)) expect(s.read(path)).toBe(content);

    s.privateFile(
      config,
      configBytes.replace("max_threads = 8", "max_threads = 2").replace("max_depth = 2", "max_depth = 1"),
    );
    s.privateFile(controller, controllerBytes.replace('model = "fixture-deep"', 'model = "drifted"'));
    expect(doctor(s, 1).issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          check: "agents",
          message: expect.stringContaining("max_threads must be 8"),
        }),
        expect.objectContaining({ check: "agents", message: expect.stringContaining("max_depth must be 2") }),
        expect.objectContaining({
          check: "models",
          message: expect.stringContaining(controller + " (drifted/high)"),
        }),
      ]),
    );
    s.privateFile(config, configBytes);
    s.privateFile(controller, controllerBytes);
    s.ok(sync);
    checkInstall(s, "fixture-deep", "high");
  } finally {
    s.cleanup();
  }
}, 30_000);
