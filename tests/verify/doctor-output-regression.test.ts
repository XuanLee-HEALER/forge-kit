import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { expectTrustRecovery } from "../helpers/coldstart-hook-contract";
import { kit, sandbox } from "../helpers/sandbox";

test("T15 Q5 sanitizes complete doctor output while retaining hook-trust and configuration diagnostics", () => {
  const s = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    s.ok([...cli, "init", s.work, "--no-ui-register"]);
    const codexHome = join(s.root, "private-codex");
    s.env.CODEX_HOME = codexHome;
    mkdirSync(codexHome);
    const configPath = join(codexHome, "config.toml");
    const trustConfig = 'model = "fixture"\n';
    writeFileSync(configPath, trustConfig);
    const hooksPath = realpathSync(join(s.work, ".codex/hooks.json"));
    const hooks = JSON.parse(readFileSync(hooksPath, "utf8")).hooks as Record<string, { hooks: unknown[] }[]>;
    const count = Object.values(hooks).flatMap((groups) => groups.flatMap((group) => group.hooks)).length;
    expect(count).toBeGreaterThan(0);

    const repo = "confidential-repository-fixture";
    s.privateFile(`${repo}/marker.txt`, "fixture\n");
    s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
    const config = parse(s.read(".workbench/workbench.yaml"));
    const extensions = {
      actions: { check: { purpose: "verify", argv: ["/usr/bin/true"] } },
      stages: { check: { action: "check", required_fixture_env: ["FORGE_FIXTURE_CHECK"] } },
      verification: { repos: { [repo]: { stages: ["check"] } }, environment: "isolated" },
    };
    const malformed = join(s.root, "private-fixture-name");
    const writeConfig = (configured: object) =>
      s.privateFile(
        ".workbench/workbench.yaml",
        stringify({ ...config, repos: [repo], extensions: configured }),
      );
    const doctor = (json: boolean, expectedCode: number) => {
      const result = s.run([...cli, "doctor", s.work, ...(json ? ["--json"] : [])]);
      const output = result.out + result.err;
      expect(result.code).toBe(expectedCode);
      const reportPath = join(s.root, "doctor-report.json");
      writeVerificationReport(
        reportPath,
        { exit_code: result.code, diagnostics: json ? JSON.parse(result.out) : output },
        {
          cwd: s.work,
          doctorProjection: true,
        },
      );
      const report = readFileSync(reportPath, "utf8");
      expect(JSON.parse(report).exit_code).toBe(expectedCode);
      for (const sensitive of [
        s.root,
        realpathSync(s.root),
        s.work,
        s.home,
        codexHome,
        hooksPath,
        repo,
        malformed,
      ]) {
        expect(report.includes(sensitive)).toBe(false);
      }
      const diagnostics = JSON.parse(report).diagnostics;
      if (json) {
        expect(diagnostics).toMatchObject({
          ok: expectedCode === 0,
          hooks_trust: { checked: true, trustedCount: 0, totalCount: count },
        });
        expect(diagnostics.hooks_trust.hint).toContain("codex resume -C <dir> <session_id>");
      } else {
        expect(diagnostics).toContain(`0/${count} trusted handler(s)`);
        expect(diagnostics).toContain("codex resume -C <dir> <session_id>");
      }
      return result.out;
    };

    // Existing doctor consumers retain the path and trust metadata when both new fields are omitted.
    writeConfig({ ...extensions, stages: { check: { action: "check" } } });
    const legacy = JSON.parse(doctor(true, 0));
    expect(legacy).toMatchObject({
      ok: true,
      root: realpathSync(s.work),
      hooks_trust: { checked: true, trustedCount: 0, totalCount: count, hooksPath },
    });
    expectTrustRecovery(legacy.hooks_trust.hint);
    expect(doctor(false, 0)).toContain(hooksPath);

    const trust = legacy.hooks_trust;
    const stage = { action: "check" };
    const action = extensions.actions.check;
    for (const [location, field, value] of [
      ["stage", "always", false],
      ["stage", "required_fixture_env", ["FORGE_FIXTURE_CHECK"]],
      ["action", "required_fixture_env", ["FORGE_FIXTURE_CHECK"]],
    ] as const) {
      const configuration = (fieldValue: unknown) => ({
        ...extensions,
        stages: { check: location === "stage" ? { ...stage, [field]: fieldValue } : stage },
        actions: { check: location === "action" ? { ...action, [field]: fieldValue } : action },
      });
      writeConfig(configuration(value));
      const valid = JSON.parse(doctor(true, 0));
      expect(valid).toMatchObject({ ok: true, root: realpathSync(s.work), hooks_trust: trust });
      expectTrustRecovery(valid.hooks_trust.hint);
      const human = doctor(false, 0);
      expect(human).toContain(`0/${count} trusted handler(s)`);
      expect(human).toContain(hooksPath);
      expectTrustRecovery(human);

      writeConfig(configuration(field === "always" ? malformed : [malformed]));
      const broken = JSON.parse(doctor(true, 1));
      expect(broken).toMatchObject({ ok: false, root: realpathSync(s.work), hooks_trust: trust });
      const issues = JSON.stringify(broken.issues);
      expect(issues).toContain(field);
      expect(issues).not.toContain(malformed);
      expect(readFileSync(join(s.root, "doctor-report.json"), "utf8")).toContain(field);
      const brokenHuman = doctor(false, 1);
      expect(brokenHuman).toContain(field);
      expect(brokenHuman).toContain(hooksPath);
      expect(readFileSync(join(s.root, "doctor-report.json"), "utf8")).toContain(field);
    }
    expect(readFileSync(configPath, "utf8")).toBe(trustConfig);
  } finally {
    s.cleanup();
  }
}, 20_000);
