import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { installedAuditFixture } from "../helpers/audit-request-fixture";

const bundle = sandbox();
let candidate: string;

beforeAll(() => {
  candidate = releaseCLI(bundle);
}, 45_000);
afterAll(() => bundle.cleanup());

const withInstalledAudit = installedAuditFixture(() => candidate);

test(
  "C1 installed review rubric treats an L2 functional invariant violation as Must-Fix",
  () =>
    withInstalledAudit((f) => {
      const skill = JSON.parse(f.s.ok([f.s.forge, "instance", "show", "skill", "review", "--json"]));
      expect(skill.source).toBe("core");
      const rubric = readFileSync(join(dirname(skill.value.path), "references/risk-rubric.md"), "utf8");
      expect(rubric).toMatch(/^(?=.*\bL1\b)(?=.*\bL2\b)(?=.*功能不变量)(?=.*Must-Fix).*$/m);
    }),
  30_000,
);
