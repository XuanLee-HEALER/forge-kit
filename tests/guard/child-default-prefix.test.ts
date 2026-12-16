import { expect, test } from "bun:test";
import { withParentFixture } from "../ledger/parent-fixture";
import {
  branchRef,
  deny,
  gitState,
  guard,
  prepareChild,
  protectedTarget,
  recordGit,
} from "./default-branch-fixture";

test.each(["heads/trunk", "refs/heads/trunk"])(
  "T01 child Guard protects default branch %s in explicit and upstream pushes",
  (branch) =>
    withParentFixture((f) => {
      const app = prepareChild(f, branch);
      app.git("config", "push.default", "upstream");
      app.git("config", "branch.fat.remote", "origin");
      const before = gitState(f, app);
      const git = recordGit(f, { "*": { exit: 1 } });

      const defaultRef = branchRef(branch);
      app.git("config", "branch.fat.merge", defaultRef);
      deny(guard(f, app, `git push origin HEAD:${defaultRef}`), protectedTarget(branch));
      deny(guard(f, app, `git push origin HEAD:${branch}`), protectedTarget(branch));
      deny(guard(f, app, "git push"), protectedTarget(branch));

      const shortRef = branchRef("fat");
      app.git("config", "branch.fat.merge", shortRef);
      for (const command of [`git push origin HEAD:${shortRef}`, "git push"]) {
        const result = guard(f, app, command);
        expect(result.decision, `${command}\n${result.text}`).toBeUndefined();
      }
      git.expectLocal();
      expect(gitState(f, app)).toEqual(before);
    }),
  30_000,
);
