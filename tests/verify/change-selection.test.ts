import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertManifest, changeSelectionFixture, selectionTask, skipped } from "./change-selection-fixture";

test("C01 validates optional conditions and matches repository-relative *, **, and ?", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.repo("app", undefined, (dir) => {
      for (const path of [
        "src/direct.ts",
        "src/deep/path.ts",
        "src/deep/path.md",
        "lib/item1.js",
        "nested/src/only.md",
      ]) {
        f.write(dir, path, path);
      }
      return f.commit(dir, "glob candidates", ["src", "lib", "nested"]);
    });
    const unconditional = { id: "always" };
    const conditional = { id: "configured", globs: ["src/*.ts"] };
    f.configure([unconditional, conditional]);
    f.open([r]);
    for (const [value, purpose] of [
      [[], "verify"],
      ["src/**", "verify"],
      [[7], "verify"],
      [[" "], "verify"],
      [["/src/**"], "verify"],
      [["src\\**"], "verify"],
      [["src/../**"], "verify"],
      [["!src/**"], "verify"],
      [["src/**"], "delivery"],
      [["src/**"], "observe"],
    ] as const) {
      f.configure([unconditional, { id: "configured", globs: value, purpose }]);
      const result = f.verify(r);
      expect(result.code, JSON.stringify([value, purpose])).not.toBe(0);
      expect(result.err + result.out).toContain("extensions.stages.configured.when_globs");
      expect(f.events()).toEqual([]);
      expect(f.evidence().filter(({ status }) => status === "pass")).toEqual([]);
    }
    f.configure([
      unconditional,
      conditional,
      { id: "starBoundary", globs: ["src/*.md", "*/direct.ts/child", "*.ts"] },
      { id: "globstar", globs: ["src/**/path.ts"] },
      { id: "globstarBoundary", globs: ["other/**/path.ts"] },
      { id: "question", globs: ["lib/item?.js"] },
      { id: "questionBoundary", globs: ["lib/ite?.js", "lib/item??.js"] },
    ]);
    f.checkPass(f.verify(r));
    expect(f.events().map(({ id }) => id)).toEqual(["always", "configured", "globstar", "question"]);
    expect(f.evidence().at(-1)?.meta.skipped_stages).toEqual([
      { ...skipped("starBoundary"), duration_ms: 0 },
      { ...skipped("globstarBoundary"), duration_ms: 0 },
      { ...skipped("questionBoundary"), duration_ms: 0 },
    ]);
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C02 uses each attachment's committed trees and includes both rename endpoints", () => {
  const f = changeSelectionFixture(["app", "second"]);
  try {
    f.configure([
      { id: "otherRepo", globs: ["exclusive/**"] },
      { id: "from", globs: ["before/**"] },
      { id: "to", globs: ["after/**"] },
      { id: "workingOnly", globs: ["uncommitted.*"] },
      { id: "always" },
    ]);
    const a = f.repo(
      "app",
      {
        "before/story.txt": "rename without edits\n",
        "delete.txt": "remove this\n",
        "modify.txt": "old content\n",
        "uncommitted.txt": "baseline content\n",
      },
      (dir) => {
        mkdirSync(join(dir, "after"));
        f.git(dir, "mv", "before/story.txt", "after/story.txt");
        f.git(dir, "rm", "delete.txt");
        f.write(dir, "modify.txt", "new content\n");
        f.write(dir, "z 空 格.txt", "new file\n");
        return f.commit(dir, "tree delta", ["modify.txt", "z 空 格.txt"]);
      },
    );
    const b = f.repo("second", undefined, (dir) => {
      f.write(dir, "exclusive/second.txt", "second repository");
      return f.commit(dir, "other tree delta", ["exclusive"]);
    });
    expect(a.base).not.toBe(b.base);
    expect(a.head).not.toBe(b.head);
    expect(f.git(a.dir, "diff", "--name-status", "-M", a.base, a.head)).toContain(
      "R100\tbefore/story.txt\tafter/story.txt",
    );
    f.write(a.source, "uncommitted.txt", "dirty tracked edit");
    f.write(a.source, "uncommitted.new", "dirty untracked file");
    f.open([a, b]);

    f.write(a.dir, "uncommitted.txt", "dirty attached checkout");
    f.write(a.dir, "uncommitted.new", "untracked in attached checkout");
    const dirty = f.verify(a);
    expect(dirty.code).not.toBe(0);
    expect(dirty.err + dirty.out).toMatch(/uncommitted changes/i);
    expect(f.events()).toEqual([]);
    expect(f.evidence()).toEqual([]);
    f.write(a.dir, "uncommitted.txt", "baseline content\n");
    rmSync(join(a.dir, "uncommitted.new"));

    f.checkPass(f.verify(a));
    const aRows = f.events();
    expect(aRows.map(({ id }) => id)).toEqual(["from", "to", "always"]);
    for (const row of aRows) {
      assertManifest(row, a, "after/story.txt\nbefore/story.txt\ndelete.txt\nmodify.txt\nz 空 格.txt\n");
    }
    expect(f.evidence().map(({ repo }) => repo)).toEqual(["app"]);
    expect(readFileSync(join(a.source, "uncommitted.txt"), "utf8")).toBe("dirty tracked edit");
    expect(existsSync(join(a.source, "uncommitted.new"))).toBe(true);

    f.checkPass(f.verify(b));
    expect(f.evidence().map(({ repo }) => repo)).toEqual(["app", "second"]);
    const bRows = f.events().slice(aRows.length);
    expect(bRows.map(({ id }) => id)).toEqual(["otherRepo", "always"]);
    for (const row of bRows) assertManifest(row, b, "exclusive/second.txt\n");
  } finally {
    f.s.cleanup();
  }
}, 30_000);

for (const distinctSha of [false, true]) {
  test("C03 treats an empty committed tree difference as trustworthy (" +
    (distinctSha ? "distinct SHA" : "same SHA") +
    ")", () => {
    const f = changeSelectionFixture();
    try {
      f.configure([{ id: "conditional", globs: ["**"] }, { id: "always" }]);
      const r = f.repo("app", undefined, distinctSha ? (dir) => f.commit(dir, "empty commit") : undefined);
      expect(r.head === r.base).toBe(!distinctSha);
      f.open([r]);
      f.checkPass(f.verify(r));
      expect(f.events().map(({ id }) => id)).toEqual(["always"]);
      assertManifest(f.events()[0], r, "");
      expect(f.evidence().at(-1)?.meta.skipped_stages).toEqual([
        { ...skipped("conditional"), duration_ms: 0 },
      ]);
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

for (const fault of ["ambiguous attachment", "missing object", "LF path"] as const) {
  test("C03 rejects an unavailable committed tree difference for " + fault, () => {
    const f = changeSelectionFixture();
    try {
      f.configure([{ id: "always" }]);
      const r =
        fault === "LF path"
          ? f.repo("app", undefined, (dir) => {
              const path = "line\nbreak.txt";
              f.write(dir, path, path);
              return f.commit(dir, "unrepresentable path", [path]);
            })
          : f.changedRepo();
      f.open([r]);
      let restore: (() => void) | undefined;
      let run = () => f.verify(r);
      const diagnostic = {
        "ambiguous attachment": /matching OPEN task|ambiguous task|unique task attachment/i,
        "missing object":
          /(?:read|invalid|missing|bad).*(?:base(?:line)?|Git object)|(?:base(?:line)?|Git object).*(?:unavailable|unreadable|not found)/i,
        "LF path": /LF|newline|represent/i,
      }[fault];
      if (fault === "ambiguous attachment") {
        const branch = "another-feature";
        const checkout = join(f.s.root, "another-attachment");
        f.git(r.dir, "worktree", "add", "-b", branch, checkout, r.head);
        f.open([{ ...r, branch, dir: checkout }], "second-open-task");
        const detached = join(f.s.root, "detached");
        f.git(r.dir, "worktree", "add", "--detach", detached, r.head);
        run = () => f.call("verify", "--cwd", detached);
      }
      if (fault === "missing object") {
        const gitDir = f.git(r.dir, "rev-parse", "--path-format=absolute", "--git-common-dir");
        const object = join(gitDir, "objects", r.base.slice(0, 2), r.base.slice(2));
        renameSync(object, object + ".held");
        restore = () => renameSync(object + ".held", object);
      }
      try {
        const failure = run();
        expect(failure.code).not.toBe(0);
        expect(failure.err + failure.out).toMatch(diagnostic);
        expect(f.events()).toEqual([]);
        expect(f.evidence(selectionTask).filter(({ status }) => status === "pass")).toEqual([]);
        if (fault === "ambiguous attachment") expect(f.evidence("second-open-task")).toEqual([]);
      } finally {
        restore?.();
      }
      if (restore) {
        f.checkPass(f.verify(r));
        assertManifest(f.events()[0], r, "src/one.ts\nsrc/two.ts\n");
      }
    } finally {
      f.s.cleanup();
    }
  }, 20_000);
}

test("C06 supplies actual read-only inputs and cleans up successful, failed and timed-out executions", () => {
  const f = changeSelectionFixture();
  try {
    const r = f.changedRepo();
    const stages = [
      { id: "zAlways" },
      { id: "skipped", globs: ["doc/**"] },
      { id: "middle", globs: ["src/**", "src/*.ts"] },
      { id: "aAfter" },
    ];
    f.configure(stages);
    f.open([r]);
    const fake = join(f.s.root, "operator-files");
    writeFileSync(fake, "wrong input\n");
    f.s.env.FORGE_VERIFY_CHANGED_FILES_FILE = fake;
    f.s.env.FORGE_VERIFY_BASE_SHA = "invalid ancestor";
    f.checkPass(f.verify(r));
    f.checkPass(f.verify(r, "--isolated"));
    expect(f.events().map(({ id }) => id)).toEqual([
      "zAlways",
      "middle",
      "aAfter",
      "zAlways",
      "middle",
      "aAfter",
    ]);
    for (const row of f.events()) assertManifest(row, r, "src/one.ts\nsrc/two.ts\n");
    expect(f.events()[0].checkout).toBe(r.dir);
    expect(f.events()[3].checkout).not.toBe(r.dir);
    expect(existsSync(f.events()[3].checkout)).toBe(false);

    for (const behavior of [{ exit: 23 }, { sleep: true }]) {
      const start = f.events().length;
      f.configure(stages, { timeout_ms: behavior.sleep ? 1000 : 1800 });
      writeFileSync(f.control, JSON.stringify({ id: "middle", ...behavior }));
      const priorPasses = f.evidence().filter(({ status }) => status === "pass");
      const result = f.verify(r, "--mode", "all");
      expect(result.code, result.err + result.out).not.toBe(0);
      const receipt = f.evidence().at(-1)!;
      expect(receipt).toMatchObject({
        status: "fail",
        meta: {
          selected_stages: ["zAlways", "middle", "aAfter"],
          skipped_stages: [skipped("skipped")],
          stages: [
            { stage: "zAlways", exit_code: 0 },
            { stage: "middle", ...(behavior.exit && { exit_code: 23 }) },
            { stage: "aAfter", exit_code: 0 },
          ],
        },
      });
      if (behavior.sleep) expect(JSON.stringify(receipt.meta.stages[1])).toMatch(/timeout|timed.out/i);
      const actual = f.events().slice(start);
      expect(actual.map(({ id }) => id)).toEqual(["zAlways", "middle", "aAfter"]);
      for (const row of actual) assertManifest(row, r, "src/one.ts\nsrc/two.ts\n");
      expect(f.evidence().filter(({ status }) => status === "pass")).toEqual(priorPasses);
    }
    expect(readFileSync(fake, "utf8")).toBe("wrong input\n");
    expect(readFileSync(f.neighbor, "utf8")).toBe("operator file");
    delete f.s.env.FORGE_VERIFY_CHANGED_FILES_FILE;
    delete f.s.env.FORGE_VERIFY_BASE_SHA;
    const direct = f.call("instance", "run", "zAlways");
    expect(direct.code, direct.err + direct.out).toBe(0);
    expect(f.events().at(-1)?.manifest).toBeUndefined();
    expect(f.events().at(-1)?.base).toBeUndefined();
  } finally {
    f.s.cleanup();
  }
}, 30_000);

test("C06 refuses manifest creation and write failures before starting a stage", () => {
  const f = changeSelectionFixture();
  try {
    f.configure([{ id: "always" }]);
    const r = f.changedRepo();
    f.open([r]);
    const originalTmp = f.s.env.TMPDIR;
    f.s.env.TMPDIR = join(f.s.root, "absent-temp-root");
    const creation = f.verify(r);
    expect(creation.code).not.toBe(0);
    expect(creation.err + creation.out).toMatch(/temporary|absent-temp-root|ENOENT/i);
    expect(f.events()).toEqual([]);
    expect(f.evidence().filter(({ status }) => status === "pass")).toEqual([]);
    f.s.env.TMPDIR = originalTmp;

    // Intercept the manifest write in this subprocess to force ENOSPC even on writable CI disks.
    const preload = join(f.s.root, "manifest-write-fault.ts");
    const attempted = join(f.s.root, "manifest-write-attempt");
    writeFileSync(
      preload,
      `
      import {readFileSync} from "node:fs";
      Bun.plugin({name: "manifest-write-fault", setup(build) {
        build.onLoad({filter: /verification-selection\\.ts$/}, ({path}) => ({
          loader: "ts",
          contents: readFileSync(path, "utf8")
            .replace(/(import\\s*{[^}]*\\b)writeFileSync\\b/, "$1writeFileSync as writeFixtureFile") +
            \`
              function writeFileSync(path, bytes, options) {
                writeFixtureFile(${JSON.stringify(attempted)}, path);
                throw new Error("ENOSPC: intentional manifest write fault");
              }
            \`,
        }));
      }});
    `,
    );
    const write = f.s.run([
      process.execPath,
      "--preload",
      preload,
      f.cli,
      "verify",
      "--task",
      selectionTask,
      "--cwd",
      r.dir,
    ]);
    expect(write.code).not.toBe(0);
    expect(write.err + write.out).toContain("ENOSPC: intentional manifest write fault");
    const ownedPath = readFileSync(attempted, "utf8");
    expect(existsSync(ownedPath)).toBe(false);
    expect(existsSync(join(ownedPath, ".."))).toBe(false);
    expect(f.events()).toEqual([]);
    expect(f.evidence().filter(({ status }) => status === "pass")).toEqual([]);
    expect(readFileSync(f.neighbor, "utf8")).toBe("operator file");

    f.checkPass(f.verify(r));
    assertManifest(f.events()[0], r, "src/one.ts\nsrc/two.ts\n");
  } finally {
    f.s.cleanup();
  }
}, 20_000);
