import { expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { collectPrScope, proveTagRange } from "../src/git-range";
import { sandbox } from "./v05-sandbox";

test("one integration step can include three approved edits to the same file", () => {
  const fixture = sandbox();
  try {
    const dir = fixture.work;
    const git = (...args: string[]) => fixture.git(dir, ...args).trim();
    const original = Array.from({length: 30}, (_, index) => `base line ${index}`);
    const edits = [[3, "approved first edit"], [13, "approved second edit"], [23, "approved third edit"]] as const;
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
    const scopes = heads.map(head => collectPrScope(dir, base, head));
    git("switch", "-c", "integration", base);
    for (const head of heads) git("merge", "--no-ff", "--no-edit", head);
    const prepared = git("rev-parse", "HEAD");
    git("switch", "main");
    git("merge", "--no-ff", "--no-edit", prepared);
    const integrated = git("rev-parse", "HEAD");
    expect(git("rev-list", "--parents", "-n", "1", integrated).split(" ")).toEqual([integrated, base, prepared]);
    const delivered = [...original];
    for (const [line, text] of edits) delivered[line] = text;
    expect(git("show", "HEAD:shared.txt")).toBe(delivered.join("\n"));
    git("tag", "clean-integration", integrated);
    expect(() => proveTagRange(dir, "clean-integration", base, scopes, Date.now() + 6_800)).not.toThrow();

    stage([...edits, [28, "unapproved extra edit"]]);
    const polluted = git("commit-tree", git("write-tree"), "-p", base, "-p", prepared,
      "-m", "Integrate branches with extra content");
    delivered[28] = "unapproved extra edit";
    expect(git("show", polluted + ":shared.txt")).toBe(delivered.join("\n"));
    git("tag", "polluted-integration", polluted);
    expect(() => proveTagRange(dir, "polluted-integration", base, scopes, Date.now() + 6_800))
      .toThrow(/changes beyond a clean two-parent merge|does not preserve the approved PR changes/i);
  } finally {
    fixture.cleanup();
  }
}, 30_000);
