import { expect, test } from "bun:test";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { verificationLocaleFixture } from "../helpers/verification-locale-fixture";

const { f, scope, cli } = verificationLocaleFixture();

test("verification uses fresh evidence when the stage locale changes", () => {
  appendFileSync(join(scope("task"), "scope.md"), "\n## Assumptions & Missing Inputs\n- NONE\n");
  cli("ledger", ["freeze", "task"]);
  const workbench = join(f.root, ".workbench");
  for (const file of ["models.toml", "ship-policy.yaml"])
    copyFileSync(join(import.meta.dir, "../../templates", file), join(workbench, file));
  const observations = join(f.root, "locales");
  const program =
    'import {appendFileSync} from "node:fs"; appendFileSync(' +
    JSON.stringify(observations) +
    ', process.env.LANG+"\\n")';
  appendFileSync(
    join(workbench, "workbench.yaml"),
    [
      "extensions:",
      "  verification: {stages: [locale]}",
      "  stages: {locale: {action: observe}}",
      "  actions:",
      "    observe: " + JSON.stringify({ purpose: "verify", cwd: ".", argv: ["bun", "-e", program] }),
      "",
    ].join("\n"),
  );
  const args = ["--task", "task", "--cwd", f.repo, "--mode", "all", "--offline"];
  for (const LANG of ["C", "C", "en_US.UTF-8"]) cli("verify", args, { LANG });
  expect(readFileSync(observations, "utf8")).toBe("C\nen_US.UTF-8\n");
});
