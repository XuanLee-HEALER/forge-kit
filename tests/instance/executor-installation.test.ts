import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { digest, historicalKit, releaseCLI } from "../helpers/historical-kit";
import { sandbox, type Sandbox } from "../helpers/sandbox";

const agentPath = ".codex/agents/executor.toml";
const modelsPath = ".workbench/models.toml";
const lockPath = ".workbench/kit-lock.json";

function expectExecutor(s: Sandbox, model: string, effort: string) {
  expect(Bun.TOML.parse(s.read(agentPath))).toMatchObject({
    name: "executor",
    model,
    model_reasoning_effort: effort,
    sandbox_mode: "workspace-write",
  });
  expect(JSON.parse(s.read(lockPath)).managed_files[agentPath]).toBe(digest(join(s.work, agentPath)));
}

test("init installs executor with the template mechanical tier and sync uses the fallback for an omitted tier", () => {
  const s = sandbox();
  try {
    s.fresh();
    expect(Bun.TOML.parse(s.read(modelsPath))).toMatchObject({
      tiers: { mechanical: { model: "gpt-6.1-terra", effort: "high" } },
    });
    expectExecutor(s, "gpt-6.1-terra", "high");
    const doctor = [s.forge, "doctor", s.work, "--json"];
    expect(JSON.parse(s.ok(doctor))).toMatchObject({ ok: true, issues: [] });

    const partial = '[tiers.standard]\nmodel = "fixture-standard"\neffort = "medium"\n';
    s.privateFile(modelsPath, partial);
    const release = releaseCLI(s);
    s.ok([release, "sync", s.work]);
    expect(s.read(modelsPath)).toBe(partial);
    expectExecutor(s, "gpt-6.1-terra", "high");
    expect(JSON.parse(s.ok(doctor))).toMatchObject({ ok: true, issues: [] });
  } finally {
    s.cleanup();
  }
}, 30_000);

test("upgrade adds executor with the private mechanical override and doctor diagnoses model or effort drift", () => {
  const s = sandbox();
  const privateModels = (model: string, effort: string) =>
    `[tiers.mechanical]\nmodel = "${model}"\neffort = "${effort}"\n`;
  const model = "fixture-mechanical";
  try {
    const previous = join(historicalKit(s, "0.7.6"), "bin/forge");
    s.ok([previous, "init", s.work]);
    expect(JSON.parse(s.read(lockPath)).kit_version).toBe("0.7.6");
    expect(existsSync(join(s.work, agentPath))).toBe(false);

    const configured = privateModels(model, "medium");
    s.privateFile(modelsPath, configured);
    const release = releaseCLI(s);
    const sync = [release, "sync", s.work];
    s.ok(sync);
    expect(s.read(modelsPath)).toBe(configured);
    expectExecutor(s, model, "medium");

    const doctor = [s.forge, "doctor", s.work, "--json"];
    expect(JSON.parse(s.ok(doctor))).toMatchObject({ ok: true, issues: [] });
    for (const [expectedModel, expectedEffort] of [
      ["fixture-alternate", "medium"],
      [model, "high"],
    ]) {
      s.privateFile(modelsPath, privateModels(expectedModel, expectedEffort));
      expect(JSON.parse(s.ok(doctor)).issues).toContainEqual({
        level: "warn",
        check: "models",
        message: expect.stringContaining(
          `${agentPath} (${model}/medium) out of sync with models.toml (${expectedModel}/${expectedEffort})`,
        ),
      });
    }
    s.ok(sync);
    expectExecutor(s, model, "high");
    expect(s.read(modelsPath)).toBe(privateModels(model, "high"));
    expect(JSON.parse(s.ok(doctor))).toMatchObject({ ok: true, issues: [] });
  } finally {
    s.cleanup();
  }
}, 30_000);
