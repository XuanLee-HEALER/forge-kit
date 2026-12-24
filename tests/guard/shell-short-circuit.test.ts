import { expect, test } from "bun:test";
import { inspectShell } from "../../src/command-analysis/shell-ast";
import { sandbox } from "../helpers/sandbox";

const cases = [
  ["simple", "fixture_left && export PGHOST=fixture-final"],
  ["nested", "{ fixture_left && export PGHOST=fixture-inner; } && export PGHOST=fixture-final"],
] as const;

for (const [name, conditional] of cases) {
  test(`Q5 ${name} short circuit retains the failed left side's environment at echo`, () => {
    const s = sandbox();
    try {
      const command = [
        "export PGHOST=fixture-start",
        "fixture_left() { export PGHOST=fixture-middle; return 1; }",
        conditional,
        'echo "$PGHOST"',
      ].join("\n");
      const actual = s.ok(["bash", "-c", command]).trim();
      expect(actual).toBe("fixture-middle");

      const inherited = inspectShell(command, s.work)
        .filter((call) => call.prefix.bin === "echo")
        .flatMap((call) => call.inheritedDbSettings);
      expect(inherited).toContain("PGHOST=" + actual);
    } finally {
      s.cleanup();
    }
  });
}
