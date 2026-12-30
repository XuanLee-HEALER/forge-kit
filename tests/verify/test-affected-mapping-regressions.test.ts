import { expect, test } from "bun:test";
import { renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { testDomains } from "../../scripts/test-affected-domains";
import { kit, sandbox } from "../helpers/sandbox";

// Discover actual test files independently of the declared target directories.
function staleDomains(root: string, domains: readonly string[]) {
  const files = [
    ...new Bun.Glob("tests/**/*{.test,.spec,_test,_spec}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}").scanSync(root),
  ];
  return [...new Set(domains)]
    .filter((domain) => !files.some((file) => file.startsWith(`tests/${domain}/`)))
    .sort();
}

test("A04 every declared domain has at least one discovered test", () => {
  expect(
    staleDomains(
      kit,
      testDomains.flatMap(([, targets]) => targets),
    ),
  ).toEqual([]);
});

test("A04 reverse domain check detects removal and rename even without exact mappings", () => {
  const s = sandbox();
  try {
    const first = "tests/alpha/first.test.ts";
    const second = "tests/beta/second.test.ts";
    const renamed = "tests/gamma/renamed.test.ts";
    s.privateFile(first, "// sample");
    s.privateFile(second, "// sample");
    expect(staleDomains(s.work, ["alpha", "beta"])).toEqual([]);
    rmSync(join(s.work, first));
    expect(staleDomains(s.work, ["alpha", "beta"])).toEqual(["alpha"]);
    expect(staleDomains(s.work, ["beta"])).toEqual([]);
    s.privateFile(first, "// restored");
    s.privateFile("tests/gamma/placeholder.ts", "// not a test");
    expect(staleDomains(s.work, ["alpha", "beta", "gamma"])).toEqual(["gamma"]);
    renameSync(join(s.work, second), join(s.work, renamed));
    expect(staleDomains(s.work, ["alpha", "beta", "gamma"])).toEqual(["beta"]);
    expect(staleDomains(s.work, ["alpha", "gamma"])).toEqual([]);
  } finally {
    s.cleanup();
  }
});
