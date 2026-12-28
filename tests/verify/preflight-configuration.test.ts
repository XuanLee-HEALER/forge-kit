import { expect, test } from "bun:test";
import { join } from "node:path";
import { realpathSync } from "node:fs";
import { stringify, parse } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

test("T15 verification contract describes incremental selection, declared fixtures, and their defaults", () => {
  const s = sandbox();
  try {
    const result = s.run([
      process.execPath,
      join(kit, "src/bin/cli.ts"),
      "instance",
      "contract",
      "verification",
      "--json",
    ]);
    expect(result.code).toBe(0);
    const text = result.out;
    expect(text).toMatch(/always/);
    expect(text).toMatch(/boolean/i);
    expect(text).toMatch(/default[^.\n]*false|defaults? to false/i);
    expect(text).toMatch(/required_fixture_env/);
    expect(text).toMatch(/non[- ]?empty/i);
    expect(text).toMatch(/FORGE_FIXTURE_/);
    expect(text).toMatch(/_TEST_FILE|_FIXTURE_FILE/);
    expect(text).toMatch(/action/i);
    expect(text).toMatch(/stage/i);
    expect(text).toMatch(/preflight|before.*checkout/i);
    expect(text).toMatch(/inherit|reus(e|ed)/i);
    expect(text).toMatch(/omit|absent|default/i);
  } finally {
    s.cleanup();
  }
});

test("T15 doctor independently rejects malformed stage and action fields and accepts omitted or valid fields", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const config = parse(s.read(".workbench/workbench.yaml"));
    const inputPath = join(s.root, "private-fixture-name");
    const make = () => ({
      actions: {
        prepare: { purpose: "prepare", argv: ["/usr/bin/true"] },
        check: { purpose: "verify", argv: ["/usr/bin/true"] },
      },
      stages: { check: { action: "check" } },
      verification: { stages: ["check"], prepare: ["prepare"], environment: "isolated" },
    });
    const doctor = (extensions: object) => {
      s.privateFile(".workbench/workbench.yaml", stringify({ ...config, repos: ["."], extensions }));
      return s.run([...cli, "doctor", ".", "--json"]);
    };
    const valid = make();
    Object.assign(valid.actions.prepare, { required_fixture_env: ["FORGE_FIXTURE_PREP"] });
    Object.assign(valid.actions.check, { required_fixture_env: ["FORGE_FIXTURE_ACTION"] });
    Object.assign(valid.stages.check, { always: true, required_fixture_env: ["VALID_TEST_ARCHIVE"] });
    for (const configuration of [make(), valid]) {
      const result = doctor(configuration);
      expect(result.code, result.err + result.out).toBe(0);
      expect(JSON.parse(result.out).ok).toBe(true);
    }
    const diagnostics = (result: ReturnType<typeof doctor>, field: string) => {
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain(field);
      const issues = JSON.stringify(JSON.parse(result.out).issues);
      expect(issues).toContain(field);
      expect(issues).not.toContain(s.root);
      expect(issues).not.toContain(realpathSync(s.root));
      expect(result.out + result.err).not.toContain(inputPath);
    };
    const malformed = ["FORGE_FIXTURE_INPUT", [], ["invalid-name"], [42], [inputPath]];
    for (const location of ["action", "stage"] as const) {
      for (const value of malformed) {
        const extensions = make();
        const target = location === "action" ? extensions.actions.check : extensions.stages.check;
        Object.assign(target, { required_fixture_env: value });
        const result = doctor(extensions);
        diagnostics(result, "required_fixture_env");
      }
    }
    for (const [field, value] of [
      ["always", "true"],
      ["when_globs", "src/**"],
      ["depends_on", "check"],
    ]) {
      const extensions = make();
      Object.assign(extensions.stages.check, { [field as string]: value });
      const result = doctor(extensions);
      if (field === "always") diagnostics(result, field);
      else {
        expect(result.code).not.toBe(0);
        expect(result.out + result.err).toContain(field as string);
      }
    }
  } finally {
    s.cleanup();
  }
}, 30_000);
