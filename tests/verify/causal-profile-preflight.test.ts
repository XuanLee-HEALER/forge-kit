import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { incrementalFixture } from "./incremental-fixture";
import { checkForbiddenPaths } from "../../src/verify/execution/forbidden-paths";

const profile = ["--profile", "acceptance"];

test("T10 doctor diagnoses missing named verify and prepare inputs per registered checkout", () => {
  const f = incrementalFixture(["app", "other", "absent"]);
  try {
    f.configure(
      [
        { id: "default" },
        { id: "named", inputs: ["missing-check.txt"] },
        { id: "external", inputs: ["outside.txt"] },
      ],
      {
        stages: ["default"],
        profiles: {
          acceptance: { stages: ["named", "external"], prepare: ["prepare"], environment: "isolated" },
        },
      },
      ["missing-prepare.txt"],
    );
    f.edit(({ extensions }) => {
      Object.assign(extensions.actions.external, { cwd: ".workbench" });
    });
    f.s.privateFile(".workbench/outside.txt", "external");
    const a = f.repo("app");
    f.repo("other", { "missing-check.txt": "other", "missing-prepare.txt": "other" });
    f.open([a]);
    const diagnose = () => {
      const result = f.call("doctor", f.s.work, "--json");
      const issues = JSON.parse(result.out).issues as Record<string, unknown>[];
      return issues
        .map((issue) => JSON.stringify(issue))
        .filter((issue) => /missing-check|missing-prepare|outside\.txt/.test(issue));
    };
    const warnings = diagnose();
    for (const [action, path] of [
      ["named", "missing-check.txt"],
      ["prepare", "missing-prepare.txt"],
    ]) {
      expect(
        warnings.some((row) => row.includes("app") && row.includes(action) && row.includes(path)),
        JSON.stringify(warnings),
      ).toBe(true);
    }
    expect(warnings.some((row) => /other|absent|outside\.txt/.test(row))).toBe(false);
    const result = f.verify(a, "--mode", "all", ...profile);
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toContain("missing-check.txt");
    expect(result.out + result.err).toContain("missing-prepare.txt");
    expect(f.events()).toEqual([]);
    for (const path of ["missing-check.txt", "missing-prepare.txt"]) {
      f.write(a.source, path, "provided");
      f.makeCandidate(a, path, "provided");
    }
    expect(diagnose()).toEqual([]);
    f.run(a, ["prepare", "named", "external"], ...profile);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T11 forbidden paths check real checkout files, directories, ignored residuals and policy", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial([{ id: "check" }], {
      forbidden_paths: ["residue", "banned.txt"],
      prepare: ["prepare"],
    });
    f.makeCandidate(r, ".gitignore", "residue/\nbanned.txt\n");
    const initial = f.run(r, ["check"]).receipt;
    f.write(r.dir, "raw/untracked.txt", "untracked");
    expect(() => checkForbiddenPaths(r.dir, ["raw/**"])).toThrow(/raw\/untracked.txt/);
    const dirty = f.verify(r, "--mode", "all");
    expect(dirty.code).not.toBe(0);
    expect(f.events().map(({ id }) => id)).toEqual(["check"]);
    rmSync(join(r.dir, "raw"), { recursive: true });
    f.write(r.dir, "residue/hidden.txt", "ignored file");
    f.write(r.dir, "banned.txt", "ignored file");
    const start = performance.now();
    const result = f.verify(r, "--mode", "all");
    const elapsed = performance.now() - start;
    expect(result.code).not.toBe(0);
    expect(result.out + result.err).toContain("residue");
    expect(result.out + result.err).toContain("banned.txt");
    expect(elapsed, "preflight elapsed ms").toBeLessThan(1000);
    console.log("T11 forbidden-path rejection elapsed ms:", Math.round(elapsed));
    expect(f.events().map(({ id }) => id)).toEqual(["check"]);
    f.edit(({ extensions }) => {
      extensions.verification.repos = { app: { forbidden_paths: [] } };
    });
    const cleared = f.run(r, ["check"]).receipt;
    expect(cleared.meta.policy_sha256).not.toBe(initial.meta.policy_sha256);
    f.edit(({ extensions }) => {
      extensions.verification.repos = { app: { forbidden_paths: ["../escape"] } };
    });
    const invalid = f.verify(r, "--mode", "all");
    expect(invalid.code).not.toBe(0);
    expect(invalid.out + invalid.err).toContain("forbidden_paths");
    f.edit(({ extensions }) => {
      extensions.verification.repos = {
        app: { forbidden_paths: ["residue", "banned.txt"], environment: "isolated" },
      };
    });
    f.run(r, ["prepare", "check"]);
    f.git(r.dir, "add", "-f", "banned.txt");
    r.head = f.commit(r.dir, "track banned file");
    const offset = f.events().length;
    const blocked = f.verify(r, "--mode", "all");
    expect(blocked.code).not.toBe(0);
    expect(blocked.out + blocked.err).toContain("banned.txt");
    expect(f.events()).toHaveLength(offset);
    f.git(r.dir, "rm", "-f", "banned.txt");
    r.head = f.commit(r.dir, "remove banned file");
    f.run(r, ["prepare", "check"]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("T12 preflight cannot be bypassed by default or named reuse and narrowing", () => {
  const f = incrementalFixture();
  try {
    const r = f.initial(
      [{ id: "check", inputs: ["input.txt"], required_fixture_env: ["FORGE_FIXTURE_TEST"] }],
      { forbidden_paths: ["residue/**/hidden"], profiles: { acceptance: { stages: ["check"] } } },
    );
    f.makeCandidate(r, ".gitignore", "residue/\n");
    const fixture = join(f.s.root, "fixture.txt");
    writeFileSync(fixture, "fixture");
    const flags = ["--fixture-env", "FORGE_FIXTURE_TEST=" + fixture];
    const narrow = ["--narrow-stage", "check=Prior probe passing receipt"];
    f.run(r, ["check"], ...flags);
    f.run(r, ["check"], ...profile, ...flags);
    const before = f.events().length;
    f.write(r.dir, "residue/hidden", "ignored");
    for (const selected of [[], profile, [...profile, ...narrow]]) {
      const result = f.verify(r, "--mode", "all", ...selected, ...flags);
      expect(result.code).not.toBe(0);
      expect(result.out + result.err).toContain("residue");
      expect(f.events()).toHaveLength(before);
    }
    rmSync(join(r.dir, "residue"), { recursive: true });
    const missingFixture = f.verify(r, "--mode", "all", ...profile, ...narrow);
    expect(missingFixture.code).not.toBe(0);
    expect(missingFixture.out + missingFixture.err).toContain("FORGE_FIXTURE_TEST");
    f.git(r.dir, "rm", "input.txt");
    r.head = f.commit(r.dir, "remove declared input");
    const missingInput = f.verify(r, "--mode", "all", ...profile, ...narrow, ...flags);
    expect(missingInput.code).not.toBe(0);
    expect(missingInput.out + missingInput.err).toContain("input.txt");
    expect(f.events()).toHaveLength(before);
    f.makeCandidate(r, "input.txt", "restored input");
    f.run(r, ["check"], ...profile, ...flags);
    const residual = join(r.dir, "residue");
    mkdirSync(residual);
    const outside = join(f.s.root, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "private.txt"), "sentinel");
    symlinkSync(outside, join(residual, "link"));
    expect(() => checkForbiddenPaths(r.dir, ["residue/**/private.txt"])).not.toThrow();
    expect(readFileSync(join(outside, "private.txt"), "utf8")).toBe("sentinel");
    chmodSync(residual, 0);
    try {
      const error = f.verify(r, "--mode", "all", ...profile, ...flags);
      expect(error.code).not.toBe(0);
      expect(error.out + error.err).toMatch(/residue|permission|EACCES/i);
      expect(error.out + error.err).not.toContain("sentinel");
    } finally {
      chmodSync(residual, 0o700);
    }
    rmSync(residual, { recursive: true });
    f.run(r, ["check"], ...profile, ...flags);
  } finally {
    f.s.cleanup();
  }
}, 30_000);
