import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectPrScope, proveTagRange } from "../../src/git/git-range";
import { sandbox } from "../helpers/sandbox";

test("one integration step can include three approved edits to the same file", () => {
  const fixture = sandbox();
  try {
    const dir = fixture.work;
    const git = (...args: string[]) => fixture.git(dir, ...args).trim();
    const original = Array.from({ length: 30 }, (_, index) => `base line ${index}`);
    const edits = [
      [3, "approved first edit"],
      [13, "approved second edit"],
      [23, "approved third edit"],
    ] as const;
    function stage(editsToApply: ReadonlyArray<readonly [number, string]>) {
      const lines = [...original];
      for (const [line, text] of editsToApply) lines[line] = text;
      writeFileSync(join(dir, "shared.txt"), lines.join("\n") + "\n");
      git("add", "--", "shared.txt");
    }

    git("init", "-b", "main");
    git("config", "user.name", "Range Fixture");
    git("config", "user.email", "fixture@example.invalid");
    stage([]);
    git("commit", "-m", "Main baseline");
    const base = git("rev-parse", "HEAD");
    const heads = edits.map((edit, index) => {
      git("switch", "-c", `pr-${index}`, base);
      stage([edit]);
      git("commit", "-m", edit[1]);
      return git("rev-parse", "HEAD");
    });
    const scopes = heads.map((head) => collectPrScope(dir, base, head));
    git("switch", "-c", "integration", base);
    for (const head of heads) git("merge", "--no-ff", "--no-edit", head);
    const prepared = git("rev-parse", "HEAD");
    git("switch", "main");
    git("merge", "--no-ff", "--no-edit", prepared);
    const integrated = git("rev-parse", "HEAD");
    expect(git("rev-list", "--parents", "-n", "1", integrated).split(" ")).toEqual([
      integrated,
      base,
      prepared,
    ]);
    const delivered = [...original];
    for (const [line, text] of edits) delivered[line] = text;
    expect(git("show", "HEAD:shared.txt")).toBe(delivered.join("\n"));
    git("tag", "clean-integration", integrated);
    expect(() => proveTagRange(dir, "clean-integration", base, scopes, Date.now() + 6_800)).not.toThrow();

    stage([...edits, [28, "unapproved extra edit"]]);
    const polluted = git(
      "commit-tree",
      git("write-tree"),
      "-p",
      base,
      "-p",
      prepared,
      "-m",
      "Integrate branches with extra content",
    );
    delivered[28] = "unapproved extra edit";
    expect(git("show", polluted + ":shared.txt")).toBe(delivered.join("\n"));
    git("tag", "polluted-integration", polluted);
    expect(() => proveTagRange(dir, "polluted-integration", base, scopes, Date.now() + 6_800)).toThrow(
      /changes beyond a clean two-parent merge|does not preserve the approved PR changes/i,
    );
  } finally {
    fixture.cleanup();
  }
}, 30_000);

test("G01/G02 approved conflict resolution survives while extra edits in the final merge are rejected", () => {
  const fixture = sandbox();
  try {
    const dir = fixture.work;
    const git = (...args: string[]) => fixture.git(dir, ...args).trim();
    function stage(file: string, line: string) {
      writeFileSync(join(dir, file), line + "\n");
      git("add", "--", file);
    }

    git("init", "-b", "main");
    git("config", "user.name", "Range Fixture");
    git("config", "user.email", "fixture@example.invalid");
    stage("shared.txt", "common");
    git("commit", "-m", "Shared baseline");
    const fork = git("rev-parse", "HEAD");
    stage("shared.txt", "main edit");
    git("commit", "-m", "Edit shared line on main");
    const mainEdit = git("rev-parse", "HEAD");
    git("switch", "-c", "proposed", fork);
    stage("shared.txt", "PR edit");
    git("commit", "-m", "Edit shared line in PR");
    const prEdit = git("rev-parse", "HEAD");
    const conflicting = fixture.run(["git", "merge", "--no-ff", "--no-edit", mainEdit]);
    expect(conflicting.code, conflicting.out + conflicting.err).toBe(1);
    expect(git("diff", "--name-only", "--diff-filter=U")).toBe("shared.txt");
    stage("shared.txt", "manually resolved");
    git("commit", "-m", "Resolve conflict while syncing main");
    const prHead = git("rev-parse", "HEAD");
    const approved = collectPrScope(dir, mainEdit, prHead);
    expect(approved.commits).toContainEqual({
      oid: prHead,
      tree: git("rev-parse", prHead + "^{tree}"),
      parents: [prEdit, mainEdit],
    });

    git("switch", "main");
    stage("main-only.txt", "independent main edit");
    git("commit", "-m", "Advance main independently");
    const base = git("rev-parse", "HEAD");
    expect(collectPrScope(dir, base, prHead)).toEqual(approved);
    git("merge", "--no-ff", "--no-edit", prHead);
    const delivered = git("rev-parse", "HEAD");
    const cleanTree = git("merge-tree", "--write-tree", "--no-messages", base, prHead);
    expect(git("rev-parse", "HEAD^{tree}")).toBe(cleanTree);
    expect(git("rev-list", "--parents", "-n", "1", delivered).split(" ")).toEqual([delivered, base, prHead]);
    expect(approved.commits.map((commit) => commit.oid)).not.toContain(delivered);
    git("tag", "approved-resolution", delivered);
    expect(() =>
      proveTagRange(dir, "approved-resolution", base, [approved], Date.now() + 6_800),
    ).not.toThrow();

    stage("extra.txt", "unapproved change");
    const pollutedTree = git("write-tree");
    expect(pollutedTree).not.toBe(cleanTree);
    const polluted = git(
      "commit-tree",
      pollutedTree,
      "-p",
      base,
      "-p",
      prHead,
      "-m",
      "Include unapproved content",
    );
    expect(git("rev-list", "--parents", "-n", "1", polluted).split(" ")).toEqual([polluted, base, prHead]);
    git("tag", "unapproved-resolution", polluted);
    expect(() => proveTagRange(dir, "unapproved-resolution", base, [approved], Date.now() + 6_800)).toThrow(
      /changes beyond a clean two-parent merge/i,
    );
  } finally {
    fixture.cleanup();
  }
}, 30_000);
