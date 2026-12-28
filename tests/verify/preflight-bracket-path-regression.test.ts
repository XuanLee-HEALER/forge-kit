import { expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { prepareFixture, verifyPass } from "./prepare-fixture";

test("T13 Q6 preserves bracketed relative input paths in preflight refusal", () => {
  const f = prepareFixture();
  try {
    const path = "routes/[id]/page.ts";
    const check = { ...f.probe("check", "", "null", "verify"), inputs: [path] };
    f.configure({ check }, { environment: "isolated", stages: ["check"] });
    f.open();
    expect(f.git(f.dir, "ls-tree", "HEAD", "--", path)).toBe("");
    const result = f.verify("--isolated");
    expect(result.code).not.toBe(0);
    const output = result.out + result.err;
    expect(output).toContain("check");
    expect(output).toContain(path);
    for (const privatePath of [f.s.root, realpathSync(f.s.root), f.dir, f.source, f.s.home]) {
      expect(output.includes(privatePath)).toBe(false);
    }
    expect(f.steps()).toEqual([]);
    expect(existsSync(f.s.probeLog)).toBe(false);
    f.expectCleaned();

    f.file(f.dir, path, "export {};\n");
    f.commit(f.dir, "supply bracketed input", path);
    verifyPass(f.verify("--isolated"));
    expect(f.steps().map(({ id }) => id)).toEqual(["check"]);
  } finally {
    f.s.cleanup();
  }
}, 20_000);
