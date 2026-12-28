import { expect, test } from "bun:test";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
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

    for (const s of [a, b]) {
      for (const json of [true, false]) {
        const result = a.run([...cli, "doctor", s.work, ...(json ? ["--json"] : [])]);
        expect(result.code).toBe(0);
        const output = result.out + result.err;
        for (const sensitive of [repoA, repoB, a.root, b.root, realpathSync(a.root), realpathSync(b.root)]) {
          expect(output.includes(sensitive)).toBe(false);
        }
        expect(output).toContain("failure_parser");
        expect(output).toContain("[repository 1]:check");
      }
    }
  } finally {
    b.cleanup();
    a.cleanup();
  }
}, 20_000);
