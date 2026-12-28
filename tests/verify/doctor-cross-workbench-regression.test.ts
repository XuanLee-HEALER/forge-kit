import { expect, test } from "bun:test";
import { readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { writeVerificationReport } from "../../src/verify/verification-output";
import { kit, sandbox } from "../helpers/sandbox";

test("T15 Q5 doctor uses the explicit workbench's repository names for redaction", () => {
  const a = sandbox();
  const b = sandbox();
  try {
    const cli = [process.execPath, join(kit, "src/bin/cli.ts")];
    const configure = (s: ReturnType<typeof sandbox>, repo: string) => {
      s.ok([...cli, "init", s.work, "--no-ui-register"]);
      s.privateFile(`${repo}/marker.txt`, "fixture\n");
      s.privateFile(`.workbench/repos/${repo}.md`, "# Fixture repository\n");
      const config = parse(s.read(".workbench/workbench.yaml"));
      s.privateFile(
        ".workbench/workbench.yaml",
        stringify({
          ...config,
          repos: [repo],
          extensions: {
            actions: { check: { purpose: "verify", argv: ["/usr/bin/true"] } },
            stages: { check: { action: "check", always: true } },
            verification: { stages: ["check"] },
          },
        }),
      );
    };
    const repoA = "private-repository-alpha-fixture";
    const repoB = "private-repository-beta-fixture";
    configure(a, repoA);
    configure(b, repoB);
    a.env.FORGE_WORKBENCH_ROOT = a.work;
    a.env.CODEX_HOME = join(a.work, "private-codex");
    a.privateFile("private-codex/config.toml", 'model = "fixture"\n');

    for (const s of [a, b]) {
      for (const json of [true, false]) {
        const result = a.run([...cli, "doctor", s.work, ...(json ? ["--json"] : [])]);
        expect(result.code).toBe(0);
        const output = result.out + result.err;
        const repo = s === a ? repoA : repoB;
        const other = s === a ? repoB : repoA;
        expect(output).toContain(repo + ":check");
        expect(output).not.toContain(other);
        const hooksPath = realpathSync(join(s.work, ".codex/hooks.json"));
        if (json) {
          expect(JSON.parse(result.out)).toMatchObject({
            root: realpathSync(s.work),
            hooks_trust: { hooksPath },
          });
        } else {
          expect(output).toContain(hooksPath);
        }
        const reportPath = join(s.root, "cross-doctor-report.json");
        writeVerificationReport(
          reportPath,
          { exit_code: result.code, diagnostics: json ? JSON.parse(result.out) : output },
          {
            cwd: s.work,
            doctorProjection: true,
          },
        );
        const report = readFileSync(reportPath, "utf8");
        expect(JSON.parse(report).exit_code).toBe(0);
        for (const sensitive of [repoA, repoB, a.root, b.root, realpathSync(a.root), realpathSync(b.root)]) {
          expect(report.includes(sensitive)).toBe(false);
        }
        expect(output).toContain("failure_parser");
        expect(report).toContain("[repository 1]:check");
        expect(report).toContain("failure_parser");
      }
    }
  } finally {
    b.cleanup();
    a.cleanup();
  }
}, 20_000);
