import { expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { kit, sandbox } from "../helpers/sandbox";

const repo = "fixture-owner/fixture-repo";
const token = "fixture-token-never-print";
const endpoint = `repos/${repo}/actions/workflows/ci.yml/runs`;
const run = (sha: string, status = "completed", conclusion: string | null = "success") => ({
  id: 101,
  head_sha: sha,
  status,
  conclusion,
  pull_requests: [],
});
const page = (...runs: unknown[]) => ({ total_count: runs.length, workflow_runs: runs });
const laterPage = (candidate: unknown) => [{ ...page(), total_count: 1 }, page(candidate)];

function fixture(workflowDispatch = false) {
  const s = sandbox();
  try {
    const remote = join(s.root, "remote.git");
    s.git(s.root, "init", "--bare", remote);
    s.git(s.work, "init", "-b", "main");
    s.git(s.work, "config", "user.name", "Fixture");
    s.git(s.work, "config", "user.email", "fixture@example.invalid");
    s.git(s.work, "config", "url.file://" + remote + ".insteadOf", "https://github.com/" + repo + ".git");
    s.git(s.work, "remote", "add", "origin", "https://github.com/" + repo + ".git");
    s.git(s.work, "commit", "--allow-empty", "-m", "base");
    const base = s.git(s.work, "rev-parse", "HEAD").trim();
    s.git(s.work, "push", "origin", "main");
    s.git(s.work, "switch", "-c", "feature");
    s.privateFile("tracked", "feature");
    s.git(s.work, "add", "tracked");
    s.git(s.work, "commit", "-m", "feature");
    const head = s.git(s.work, "rev-parse", "HEAD").trim();
    s.git(s.work, "switch", "main");
    s.git(s.work, "merge", "--no-ff", "feature", "-m", "merge");
    const sha = s.git(s.work, "rev-parse", "HEAD").trim();
    s.git(s.work, "push", "origin", "main");
    s.git(s.work, "update-ref", "refs/remotes/origin/main", base);
    expect(head).not.toBe(sha);
    expect(s.git(s.work, "rev-parse", head + "^{tree}")).toBe(s.git(s.work, "rev-parse", sha + "^{tree}"));
    const pr = {
      number: 1,
      merged_at: "2026-12-26T00:00:00Z",
      merge_commit_sha: sha,
      base: { ref: "main", repo: { full_name: repo } },
      head: { sha: head },
    };
    const directPath = `${endpoint}?head_sha=${sha}`;
    const headPath = `${endpoint}?head_sha=${head}`;
    const prPath = `repos/${repo}/commits/${sha}/pulls`;
    const checkSteps = parse(readFileSync(join(kit, ".github/workflows/release.yml"), "utf8")).jobs.check
      .steps;
    const checkStep = checkSteps.find((step: { run?: string }) =>
      step.run?.includes("scripts/verify-release-ci.sh"),
    );
    copyFileSync(
      join(kit, "scripts/verify-release-ci.sh"),
      s.privateFile("scripts/verify-release-ci.sh", ""),
    );
    s.env.RELEASE_SHA = sha;
    let gateDirectory = s.work;
    if (workflowDispatch) {
      // Manual dispatch selects an old tag, using immutable gate code from the running workflow.
      const tag = "v0.13.9";
      s.git(s.work, "tag", tag);
      s.git(s.work, "push", "origin", "refs/tags/" + tag);
      s.git(s.work, "switch", "-c", "workflow");
      copyFileSync(
        join(kit, ".github/workflows/release.yml"),
        s.privateFile(".github/workflows/release.yml", ""),
      );
      s.git(s.work, "add", "scripts/verify-release-ci.sh", ".github/workflows/release.yml");
      s.git(s.work, "commit", "-m", "add release gate");
      const workflowSha = s.git(s.work, "rev-parse", "HEAD").trim();
      s.git(s.work, "push", "origin", "workflow");
      expect(workflowSha).not.toBe(sha);
      const targetCheckout = checkSteps[0];
      expect(targetCheckout.with.ref).toBe("refs/tags/${{ inputs.tag || github.ref_name }}");
      s.git(
        s.work,
        "checkout",
        "--detach",
        targetCheckout.with.ref.replace("${{ inputs.tag || github.ref_name }}", tag),
      );
      expect(existsSync(join(s.work, "scripts/verify-release-ci.sh"))).toBe(false);
      const target = checkSteps.find((step: { id?: string }) => step.id === "target");
      expect(target.env.RELEASE_TAG).toBe("${{ inputs.tag || github.ref_name }}");
      s.env.RELEASE_TAG = tag;
      s.env.GITHUB_OUTPUT = join(s.root, "outputs");
      s.ok(["bash", "-euo", "pipefail", "-c", target.run]);
      s.env.RELEASE_SHA = s.read("../outputs").trim().replace(/^sha=/, "");
      expect(s.env.RELEASE_SHA).toBe(sha);

      const gateCheckout = checkSteps.find(
        (step: { with?: { ref?: string } }) => step.with?.ref === "${{ github.workflow_sha }}",
      );
      expect(gateCheckout.with.repository).toBe("${{ github.repository }}");
      expect(gateCheckout.with["fetch-depth"]).toBe(0);
      expect(gateCheckout.with.path).toBe(checkStep["working-directory"]);
      gateDirectory = join(s.work, gateCheckout.with.path);
      s.git(s.work, "clone", "--no-checkout", remote, gateDirectory);
      s.git(
        gateDirectory,
        "config",
        "url.file://" + remote + ".insteadOf",
        "https://github.com/" + repo + ".git",
      );
      s.git(gateDirectory, "remote", "set-url", "origin", "https://github.com/" + repo + ".git");
      s.git(
        gateDirectory,
        "checkout",
        "--detach",
        gateCheckout.with.ref.replace("${{ github.workflow_sha }}", workflowSha),
      );
      expect(s.git(gateDirectory, "rev-parse", "HEAD").trim()).toBe(workflowSha);
      s.git(gateDirectory, "update-ref", "refs/remotes/origin/main", base);
    }
    s.env.GITHUB_REPOSITORY = repo;
    s.env.GH_TOKEN = token;
    s.env.FIXTURE_ROOT = s.root;
    const git = s.ok(["which", "git"]).trim();
    s.env.FIXTURE_GIT = git;
    const executable = (name: string, body: string) =>
      chmodSync(s.privateFile("../bin/" + name, body), 0o755);
    executable(
      "git",
      `#!/bin/sh
printf 'git %s\\n' "$*" >> "$FIXTURE_ROOT/log"
if [ "$*" = "remote get-url origin" ]; then printf "https://github.com/fixture-owner/fixture-repo.git\\n"; exit 0; fi
case " $* " in
  *" $FAIL_GIT "*) if [ -n "$FAIL_GIT" ]; then exit 91; fi ;;
esac
exec "$FIXTURE_GIT" "$@"
`,
    );
    executable(
      "gh",
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
const root = process.env.FIXTURE_ROOT;
const fs = require("node:fs");
fs.appendFileSync(root+"/log", "gh "+JSON.stringify(args)+"\\n");
if (args[0] !== "api" || !args.includes("--paginate") || !args.includes("--slurp") || args[args.indexOf("--hostname")+1] !== "github.com") process.exit(90);
const path = args.find(arg => arg.startsWith("repos/"));
const url = new URL(path, "https://example.invalid");
const sha = url.searchParams.get("head_sha") || args.find(arg => arg.startsWith("head_sha="))?.slice(9);
const key = url.pathname.slice(1) + (sha ? "?head_sha="+sha : "");
const response = JSON.parse(fs.readFileSync(root+"/responses", "utf8"))[key];
if (response === undefined || response === null) process.exit(92);
if (response?.failAfter) { console.log(JSON.stringify(response.failAfter)); process.exit(93); }
if (typeof response === "string") console.log(response);
else console.log(JSON.stringify(response));
`,
    );
    function execute(responses: Record<string, unknown>) {
      s.privateFile("../responses", JSON.stringify(responses));
      s.privateFile("../log", "");
      if (workflowDispatch) {
        expect(checkStep.run.trim()).toBe("bash scripts/verify-release-ci.sh");
        expect(checkStep.env).toMatchObject({
          RELEASE_SHA: "${{ steps.target.outputs.sha }}",
          GITHUB_REPOSITORY: "${{ github.repository }}",
          GH_TOKEN: "${{ github.token }}",
        });
        expect(checkStep.if).toBeUndefined();
        expect(checkStep["continue-on-error"]).not.toBe(true);
      }
      const before = s.ok([git, "--git-dir", remote, "show-ref"]);
      const result = s.run(
        [
          "bash",
          "-euo",
          "pipefail",
          "-c",
          workflowDispatch ? checkStep.run : "bash scripts/verify-release-ci.sh",
        ],
        gateDirectory,
      );
      const log = s.read("../log");
      expect(result.out + result.err + log).not.toContain(token);
      expect(log).not.toMatch(/gh .*"release"|git .*push|just |docs-build/);
      expect(s.ok([git, "--git-dir", remote, "show-ref"])).toBe(before);
      if (result.code === 0) {
        expect(log.indexOf("fetch")).toBeGreaterThanOrEqual(0);
        expect(log.indexOf("merge-base")).toBeGreaterThan(log.indexOf("fetch"));
        expect(log.indexOf("\ngh ")).toBeGreaterThan(log.indexOf("merge-base"));
      }
      return { ...result, log };
    }
    return { ...s, base, head, sha, pr, remote, directPath, headPath, prPath, gateDirectory, execute };
  } catch (error) {
    s.cleanup();
    throw error;
  }
}

test("G01/W03 manual old-tag release, fresh main ancestry and direct exact-head CI from the actual YAML gate", () => {
  const f = fixture(true);
  try {
    expect(f.git(f.gateDirectory, "rev-parse", "origin/main").trim()).toBe(f.base);
    const result = f.execute({ [f.directPath]: [page(run(f.sha))] });
    expect(result.code, result.err).toBe(0);
    expect(result.log).toContain(f.directPath);
    expect(result.log).not.toContain(f.prPath);
    expect(f.git(f.gateDirectory, "rev-parse", "origin/main").trim()).toBe(f.sha);
    const paginated = f.execute({ [f.directPath]: laterPage(run(f.sha)) });
    expect(paginated.code, paginated.err).toBe(0);
    expect(paginated.log).toContain(f.directPath);
    expect(paginated.log).not.toContain(f.prPath);
    expect(f.execute({ [f.directPath]: [page()], [f.prPath]: [[]] }).code).not.toBe(0);
  } finally {
    f.cleanup();
  }
}, 30_000);

test("G02 rejects stale ancestry, absent/invalid/unknown SHA and Git errors", () => {
  const f = fixture();
  try {
    const evidence = { [f.directPath]: [page(run(f.sha))] };
    f.git(f.work, "update-ref", "refs/remotes/origin/main", f.sha);
    f.git(f.root, "--git-dir", f.remote, "update-ref", "refs/heads/main", f.base);
    expect(f.execute(evidence).code).not.toBe(0);
    f.git(f.root, "--git-dir", f.remote, "update-ref", "refs/heads/main", f.sha);
    for (const sha of ["", "invalid", "1".repeat(40)]) {
      f.env.RELEASE_SHA = sha;
      expect(f.execute(evidence).code).not.toBe(0);
    }
    f.env.RELEASE_SHA = f.sha;
    for (const operation of ["fetch", "merge-base"]) {
      f.env.FAIL_GIT = operation;
      expect(f.execute(evidence).code).not.toBe(0);
    }
  } finally {
    f.cleanup();
  }
}, 30_000);

test("G03/G04/G05/G06/G07 equal-tree PR proof and fail-closed evidence predicates and pagination", () => {
  const f = fixture();
  try {
    const evidence = (
      direct: unknown = [page()],
      prs: unknown = [[f.pr]],
      head: unknown = [page(run(f.head))],
    ) => ({ [f.directPath]: direct, [f.prPath]: prs, [f.headPath]: head });
    for (const direct of [
      [page()],
      [page(run(f.sha, "completed", "failure"))],
      [page(run(f.sha, "in_progress", null))],
    ]) {
      const result = f.execute(evidence(direct));
      expect(result.code, result.err).toBe(0);
      expect(result.log).toContain(f.prPath);
      expect(result.log).toContain(f.head);
    }
    const paginated = f.execute({ [f.directPath]: laterPage(run(f.sha)) });
    expect(paginated.code, paginated.err).toBe(0);
    expect(paginated.log).toContain(f.directPath);
    expect(paginated.log).not.toContain(f.prPath);
    const noPRs = [[]];
    for (const direct of [
      [page(run(f.base))],
      [page(run(f.sha, "in_progress", null))],
      [page(run(f.sha, "completed", "failure"))],
      [page()],
      { failAfter: [page(run(f.sha))] },
      [{ ...page(run(f.sha)), total_count: 2 }],
    ]) {
      expect(f.execute(evidence(direct, noPRs)).code).not.toBe(0);
    }
    expect(f.execute(evidence([page()], { failAfter: [[f.pr]] })).code).not.toBe(0);
    expect(f.execute(evidence([page()], [[f.pr]], { failAfter: [page(run(f.head))] })).code).not.toBe(0);
    expect(f.execute(evidence([page()], [[], [f.pr]], laterPage(run(f.head)))).code).toBe(0);
    for (const headRun of [
      run(f.base),
      run(f.head, "queued", null),
      run(f.head, "completed", "failure"),
      { status: "completed", conclusion: "success" },
      { ...run(f.head), status: null },
      { ...run(f.head), conclusion: 3 },
    ]) {
      expect(f.execute(evidence([page()], [[f.pr]], [page(headRun)])).code).not.toBe(0);
    }
    for (const pr of [
      { ...f.pr, merge_commit_sha: f.head },
      { ...f.pr, merged_at: null },
      { ...f.pr, base: { ...f.pr.base, ref: "other" } },
      { ...f.pr, base: { ...f.pr.base, repo: { full_name: "other/repo" } } },
      { ...f.pr, head: { sha: f.base } },
      { ...f.pr, head: {} },
      { ...f.pr, base: {} },
    ]) {
      const responses = {
        ...evidence([page()], [[pr]]),
        [`${endpoint}?head_sha=${f.base}`]: [page(run(f.base))],
      };
      expect(f.execute(responses).code).not.toBe(0);
    }
    for (const prs of [
      [[f.pr, { ...f.pr, number: 2 }]],
      [[f.pr], [{ ...f.pr, number: 2 }]],
      [[f.pr], null],
      "invalid",
      {},
      null,
    ]) {
      expect(f.execute(evidence([page()], prs)).code).not.toBe(0);
    }
    for (const direct of [
      null,
      "invalid",
      {},
      [page(run(f.sha)), null],
      [page({ head_sha: f.sha, status: "completed" })],
    ]) {
      expect(f.execute(evidence(direct)).code).not.toBe(0);
    }
    for (const head of [null, "invalid", {}, [page(run(f.head)), null]]) {
      expect(f.execute(evidence([page()], [[f.pr]], head)).code).not.toBe(0);
    }
    f.env.FAIL_GIT = f.head + "^{tree}";
    expect(f.execute(evidence()).code).not.toBe(0);
  } finally {
    f.cleanup();
  }
}, 30_000);
