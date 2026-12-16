import { expect, test } from "bun:test";
import { join } from "node:path";
import { branchRef, fetchRef, recordGit } from "../guard/default-branch-fixture";
import { withParentFixture } from "../ledger/parent-fixture";

test(
  "T08 Git helpers use the non-Guard default timeout and respect a shorter explicit budget",
  () =>
    withParentFixture((f) => {
      const app = f.repo("app", "trunk");
      app.git("symbolic-ref", "--delete", fetchRef("origin", "HEAD"));
      const stdout = `ref: ${branchRef("trunk")}\tHEAD\n${app.base}\tHEAD\n`;
      const git = recordGit(f, { [app.bare]: { delay: 3500, stdout } });
      const modulePath = join(import.meta.dir, "../../src/git/default-branch.ts");
      const script = `
      import { checkoutDefaultBranch, pushRemoteDefaultBranch } from ${JSON.stringify(modulePath)};
      console.log(JSON.stringify([
        checkoutDefaultBranch(process.cwd(), 1000),
        pushRemoteDefaultBranch(process.cwd(), "origin", 1000),
        checkoutDefaultBranch(process.cwd()),
        pushRemoteDefaultBranch(process.cwd(), "origin"),
      ]));
    `;
      const result = f.s.run([process.execPath, "-e", script], app.dir);
      expect(result.code, result.err).toBe(0);
      expect(JSON.parse(result.out)).toEqual([null, null, "trunk", "trunk"]);
      expect(git.defaultDestinations()).toEqual(Array(4).fill(app.bare));
    }),
  15_000,
);

test("T07 both Git helpers use their same-address local proof without ls-remote", () =>
  withParentFixture((f) => {
    const app = f.repo("app", "release/trunk");
    const git = recordGit(f, { "*": { exit: 9 } });
    const modulePath = join(import.meta.dir, "../../src/git/default-branch.ts");
    const script = `
      import { checkoutDefaultBranch, pushRemoteDefaultBranch } from ${JSON.stringify(modulePath)};
      console.log(JSON.stringify([
        checkoutDefaultBranch(process.cwd()),
        pushRemoteDefaultBranch(process.cwd(), "origin"),
      ]));
    `;
    const result = f.s.run([process.execPath, "-e", script], app.dir);
    expect(result.code, result.err).toBe(0);
    expect(JSON.parse(result.out)).toEqual(["release/trunk", "release/trunk"]);
    git.expectLocal();
  }));
