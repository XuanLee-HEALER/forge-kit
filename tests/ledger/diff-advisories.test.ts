import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { reviewSession } from "../helpers/review-session";
import { sandbox } from "../helpers/sandbox";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { type Fixture, type Repo, type Task, timeout, verify } from "../helpers/evidence-fixture";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => {
  release.cleanup();
  expect(existsSync(release.root)).toBe(false);
});

function changeFiles(repo: Repo, from: number, count: number, lines: number, message: string) {
  const paths = Array.from({ length: count }, (_, index) => `change-${from + index}.txt`);
  for (const [index, path] of paths.entries()) {
    writeFileSync(join(repo.dir, path), "candidate line\n".repeat(index === 0 ? lines - count + 1 : 1));
  }
  repo.git("add", "--", ...paths);
  repo.git("commit", "-m", message);
  return repo.head();
}

function gitSize(repo: Repo, base: string) {
  const range = `${base}..${repo.head()}`;
  const changedLines = repo
    .git("diff", "--numstat", range)
    .split("\n")
    .reduce((total, row) => {
      const [added, deleted] = row.split("\t").map(Number);
      return total + added! + deleted!;
    }, 0);
  return {
    repo: repo.name,
    commit_count: repo.git("rev-list", range).split("\n").length,
    file_count: repo.git("diff", "--name-only", range).split("\n").length,
    changed_lines: changedLines,
  };
}

type Size = ReturnType<typeof gitSize>;
function advice(view: { advisories?: unknown[] }, expected?: Size) {
  if (!expected) {
    expect(view.advisories ?? []).toEqual([]);
    return;
  }
  expect(view.advisories).toEqual([
    expect.objectContaining({ ...expected, guidance: expect.stringMatching(/split.*logical.*slices/i) }),
  ]);
}

function reviewArgs(f: Fixture, task: Task, base: string) {
  const repo = task.repo;
  const report = f.s.privateFile(`.workbench/runs/${task.id}/fixture-report.md`, "Verified the candidate.\n");
  return [
    "ledger",
    "review-record",
    task.id,
    "--repo",
    repo.name,
    "--branch",
    repo.branch,
    "--base",
    base,
    "--head",
    repo.head(),
    "--role",
    "quality",
    "--status",
    "pass",
    "--report",
    report,
    "--summary",
    "Reviewed the fixture diff",
    "--session-id",
    reviewSession("fixture-quality"),
  ];
}

function readiness(f: Fixture, task: Task, ready: boolean) {
  const observed = f.call("ledger", "readiness", task.id, "--json");
  expect(observed.code, observed.out + observed.err).toBe(ready ? 0 : 1);
  const view = JSON.parse(observed.out);
  expect(view).toMatchObject({
    ready,
    bindings: [{ repo: task.repo.name, branch: task.repo.branch, head: task.repo.head() }],
  });
  if (ready) expect(view.missing).toEqual([]);
  return view;
}

test.each([
  { label: "small and canceled change", files: 2, lines: 2, commits: 3, warn: false },
  { label: "multi-commit thresholds", files: 80, lines: 8_000, commits: 2, warn: false },
  { label: "single-commit threshold", files: 1, lines: 3_000, commits: 1, warn: false },
  { label: "single-commit excess", files: 1, lines: 3_001, commits: 1, warn: true },
  { label: "file count excess", files: 81, lines: 81, commits: 2, warn: true },
  { label: "line count excess", files: 2, lines: 8_001, commits: 2, warn: true },
])(
  "D1 $label preserves readiness and review outcomes",
  ({ files, lines, commits, warn }) => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      const initialized = f.initRepo("service");
      const repo = { ...initialized, base: initialized.head() };
      let reviewBase = repo.base;
      if (commits === 3) {
        const canceled = changeFiles(repo, 100, 1, 8_001, "Add temporary draft");
        repo.git("revert", "--no-edit", canceled);
        expect(repo.git("diff", "--numstat", `${repo.base}..${canceled}`)).toMatch(/^8001\t/);
      }
      if (commits === 2) {
        const intermediate = changeFiles(repo, 0, 1, 1, "Add supporting change");
        if (lines === 8_001) reviewBase = intermediate;
        changeFiles(repo, 1, files - 1, lines - 1, "Add main change");
      } else {
        changeFiles(repo, 0, files, lines, "Add candidate change");
      }
      const task = f.open(repo, "diff-size-fixture");
      const deliverySize = gitSize(repo, repo.base);
      expect(deliverySize).toEqual({
        repo: repo.name,
        commit_count: commits,
        file_count: files,
        changed_lines: lines,
      });
      const reviewSize = gitSize(repo, reviewBase);
      if (lines === 8_001) {
        expect(reviewBase).not.toBe(repo.base);
        expect(reviewSize).toEqual({ repo: repo.name, commit_count: 1, file_count: 1, changed_lines: 8_000 });
      }
      const expected = warn ? deliverySize : undefined;
      const blocked = readiness(f, task, false);
      expect(blocked.missing.join("\n")).toMatch(/missing completed verification/i);
      advice(blocked, expected);

      const review = success(f.call(...reviewArgs(f, task, reviewBase)));
      advice(review, warn ? reviewSize : undefined);
      expect(f.ledger("reviews", task.id).at(-1)).toMatchObject({
        seq: review.seq,
        base: reviewBase,
        head: repo.head(),
        status: "pass",
      });
      if (reviewBase !== repo.base) task.review();
      verify(f, task);
      advice(readiness(f, task, true), expected);
    });
  },
  timeout,
);

test(
  "D1 a failed numstat read only suppresses the advisory and reports malformed reviews as before",
  () => {
    withLifecycle(candidate, (f) => {
      f.configure({ passes: true });
      const initialized = f.initRepo("service");
      const repo = { ...initialized, base: initialized.head() };
      changeFiles(repo, 0, 1, 3_001, "Add a large candidate");
      const task = f.open(repo, "diff-stat-failure");
      const expected = gitSize(repo, repo.base);
      const { advisories: blockedAdvice, ...blocked } = readiness(f, task, false);
      advice({ advisories: blockedAdvice }, expected);
      const malformed = reviewArgs(f, task, repo.head());
      const failed = f.call(...malformed);
      refusal(failed, /review diff is empty/i);
      expect(f.ledger("reviews", task.id)).toEqual([]);

      const realGit = Bun.which("git", { PATH: f.s.env.PATH });
      expect(realGit).toBeTruthy();
      const trace = join(f.s.root, "numstat.log");
      f.s.env.FIXTURE_REAL_GIT = realGit!;
      f.s.env.FIXTURE_NUMSTAT_TRACE = trace;
      const wrapper = join(f.s.bin, "git");
      writeFileSync(
        wrapper,
        [
          "#!/bin/sh",
          'for arg do case "$arg" in --numstat) printf "refused\\n" >> "$FIXTURE_NUMSTAT_TRACE"; exit 71;; esac; done',
          'exec "$FIXTURE_REAL_GIT" "$@"',
          "",
        ].join("\n"),
        { mode: 0o755 },
      );

      expect(readiness(f, task, false)).toEqual(blocked);
      expect(f.call(...malformed)).toEqual(failed);
      expect(f.ledger("reviews", task.id)).toEqual([]);
      const receipt = success(f.call(...reviewArgs(f, task, repo.base)));
      advice(receipt);
      expect(f.ledger("reviews", task.id).at(-1)).toMatchObject({
        seq: receipt.seq,
        base: repo.base,
        head: repo.head(),
        status: "pass",
      });
      verify(f, task);
      const ready = readiness(f, task, true);
      advice(ready);
      expect(readFileSync(trace, "utf8")).toBe("refused\n".repeat(3));
      unlinkSync(wrapper);
      const { advisories: readyAdvice, ...normalReady } = readiness(f, task, true);
      expect(normalReady).toEqual(ready);
      advice({ advisories: readyAdvice }, expected);
    });
  },
  timeout,
);
