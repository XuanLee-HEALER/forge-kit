import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { stringify } from "yaml";
import { recordReview } from "../../src/ledger/review/review-record";
import { sandbox } from "../helpers/sandbox";
import type { browserFixture } from "./browser-fixture";
import { writeFixtureFile } from "./http-fixture";
import { installProjectionSkills } from "./projection-fixture";
import { reviewSession } from "../helpers/review-session";

export const gatesTask = "browser-gates";
export const gatesTitle = "Browser gates " + "LongUnbrokenTaskTitleForResponsiveWrap".repeat(3);
export const shortGate = { repo: "app", branch: "work" };
export const longGate = {
  repo: "client",
  branch: "feature/observatoryGateBindingWithAnUnbrokenBranchNameForTheNarrowViewport",
};
export const unknownGate = { repo: "missing", branch: "detached" };

type Workbench = ReturnType<typeof browserFixture>["alpha"];

/** Use genuine commits and frozen review evidence, plus one unavailable attachment. */
export function seedBrowserGates({ path, ledger }: Workbench) {
  const git = sandbox();
  try {
    const task = ledger!;
    installProjectionSkills(path);
    writeFixtureFile(
      join(path, ".workbench/workbench.yaml"),
      stringify({
        name: "alpha",
        repos: [shortGate.repo, longGate.repo, unknownGate.repo],
        extensions: {
          delivery: { endpoint: "push", stages: ["ship"] },
          review: { required_roles: { targeted: ["quality"] } },
        },
      }),
    );
    task.openTask({ task_id: gatesTask, title: gatesTitle, endpoint: "push", depth: "targeted" });

    const mounts = [shortGate, longGate].map((binding) => {
      const dir = join(path, binding.repo);
      const file = join(dir, "file.txt");
      mkdirSync(dir);
      git.git(dir, "init", "-b", binding.branch);
      git.git(dir, "config", "user.name", "Fixture");
      git.git(dir, "config", "user.email", "fixture@example.invalid");
      writeFixtureFile(file, "Base\n");
      git.git(dir, "add", "--", "file.txt");
      git.git(dir, "commit", "-m", "Base");
      const base = git.git(dir, "rev-parse", "HEAD").trim();
      writeFixtureFile(file, binding.repo + " candidate " + "wide-fixture-".repeat(100) + "\n");
      git.git(dir, "add", "--", "file.txt");
      git.git(dir, "commit", "-m", "Candidate");
      const head = git.git(dir, "rev-parse", "HEAD").trim();
      task.attachRepo({ task_id: gatesTask, ...binding, base_sha: base, head_sha: head, worktree: dir });
      return { ...binding, base, head };
    });
    task.attachRepo({ task_id: gatesTask, ...unknownGate });
    writeFixtureFile(
      join(path, ".workbench/specs", gatesTask, "scope.md"),
      "Browser gates fixture.\n\n## Assumptions & Missing Inputs\n- NONE\n",
    );
    task.freezeSpec({ task_id: gatesTask, locked_test_globs: [] });
    const report = join(path, ".workbench/runs", gatesTask, "review.md");
    writeFixtureFile(report, "Browser review fixture\n");
    for (const { repo, branch, base, head } of mounts) {
      const receipt = repo === shortGate.repo ? { status: "pass" } : { status: "blocked", risk: "L1" };
      const record = {
        repo,
        branch,
        base,
        head,
        role: "quality",
        report,
        "session-id": reviewSession("browser-gates-review"),
      };
      if (repo === longGate.repo)
        recordReview(task, gatesTask, {
          ...record,
          status: "pass",
          summary: "Historical arm accepted fixture",
        });
      recordReview(task, gatesTask, {
        ...record,
        summary: "Browser review fixture",
        ...receipt,
      });
    }
  } finally {
    git.cleanup();
  }
}
