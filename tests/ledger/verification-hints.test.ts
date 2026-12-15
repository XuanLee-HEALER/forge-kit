import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { type CommandResult, success, withLifecycle } from "../helpers/v070-lifecycle";

const release = sandbox();
const timeout = 45_000;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());
const configPath = ".workbench/workbench.yaml";
type Fixture = Parameters<Parameters<typeof withLifecycle>[1]>[0];
type Repo = ReturnType<Fixture["initRepo"]>;
type Task = ReturnType<Fixture["open"]>;
type Environment = "isolated" | "worktree";
type Recommendation = "configure_prepare_or_confirm_worktree" | "prefer_isolated" | "use_configured";
type Selection = { prepare?: string[]; environment?: Environment };
interface Hint {
  repo: string;
  configured_environment: Environment;
  prepare_configured: boolean;
  prepare_actions: string[];
  touched_dependency_or_build_files: string[];
  recommendation: Recommendation;
  reason: string;
}

function configure(f: Fixture, names: string[], selection: Selection, repos?: Record<string, Selection>) {
  const { s } = f;
  const config = parse(s.read(configPath));
  const trace = join(s.root, "action-calls");
  const flag = join(s.root, "reject-stage");
  const append = 'printf "%s:%s\\n" "$1" "$FORGE_VERIFY_ENVIRONMENT" >> "$2"';
  const prepare = (id: string) => ({
    purpose: "prepare",
    cwd: ".workbench",
    inputs: ["fixture.txt"],
    argv: ["/bin/sh", "-c", append, "prepare", id, trace],
  });
  const input = s.privateFile(".workbench/fixture.txt", "the initial preparation input");
  config.repos = names;
  config.extensions = {
    actions: {
      first: prepare("first"),
      second: prepare("second"),
      check: {
        purpose: "verify",
        argv: ["/bin/sh", "-c", append + '\n[ ! -e "$3" ]', "verify", "check", trace, flag],
      },
    },
    stages: { check: { action: "check" } },
    verification: { ...selection, stages: ["check"], ...(repos && { repos }) },
  };
  s.privateFile(configPath, stringify(config));
  return {
    input,
    flag,
    trace: () => (existsSync(trace) ? readFileSync(trace, "utf8").trimEnd().split("\n") : []),
  };
}

function commitFiles(f: Fixture, repo: Repo, files: string[]) {
  for (const path of files)
    f.s.privateFile(join(repo.name, path), path.endsWith(".json") ? "{}\n" : "fixture\n");
  // The shared fixture excludes installation assets in the root repository.
  repo.git("add", "-f", "--", ...files);
  repo.git("commit", "-m", "Update fixture inputs");
}

function readiness(f: Fixture, task: Task, repo?: Repo) {
  const result = f.call("ledger", "readiness", task.id, ...(repo ? ["--repo", repo.name] : []), "--json");
  expect(result.err).toBe("");
  const { verification_hints, ...gate } = JSON.parse(result.out);
  expect(result.code).toBe(gate.ready ? 0 : 1);
  expect(verification_hints).toBeArray();
  return { code: result.code, gate, hints: verification_hints as Hint[] };
}

function full(f: Fixture, task: Task, repo: Repo, ...flags: string[]): CommandResult {
  return f.call("verify", "--task", task.id, "--repo", repo.name, "--mode", "all", ...flags);
}

test(
  "R01 readiness reports each branch of the preparation decision table",
  () => {
    const isolatedEmpty = /no .*prepar.*configured.*(?:none|need)/i;
    const unchanged = /no .*dependenc.*build files changed/i;
    const isolatedPrepared = /isolated.*includes preparation/i;
    const configureFirst = "configure_prepare_or_confirm_worktree";
    const useConfigured = "use_configured";
    for (const [environment, prepared, changed, recommendation, reason] of [
      ["isolated", false, true, configureFirst, isolatedEmpty],
      ["isolated", false, false, configureFirst, isolatedEmpty],
      ["worktree", false, true, configureFirst, /dependenc.*build.*changed.*configur.*local dependenc/i],
      ["worktree", true, true, "prefer_isolated", /dependenc.*build.*changed.*preparation.*isolated/i],
      ["isolated", true, true, useConfigured, isolatedPrepared],
      ["isolated", true, false, useConfigured, isolatedPrepared],
      ["worktree", false, false, useConfigured, unchanged],
      ["worktree", true, false, useConfigured, unchanged],
    ] as const) {
      withLifecycle(candidate, (f) => {
        const repo = f.initRepo("service");
        commitFiles(f, repo, changed ? ["app/package.json"] : ["src/module.ts"]);
        const task = f.open(repo, "decision");
        const prepare = prepared ? ["first"] : [];
        const { trace } = configure(f, [repo.name], { environment, prepare });
        const expected = {
          repo: repo.name,
          configured_environment: environment,
          prepare_configured: prepared,
          prepare_actions: prepare,
          touched_dependency_or_build_files: changed ? ["app/package.json"] : [],
          recommendation,
          reason: expect.stringMatching(reason),
        };
        expect(readiness(f, task).hints).toEqual([expected]);
        expect(readiness(f, task, repo).hints).toEqual([expected]);
        expect(trace()).toEqual([]);
      });
    }
  },
  timeout,
);

test(
  "R02 readiness respects repository scope and only classifies committed dependency and build paths",
  () => {
    withLifecycle(candidate, (f) => {
      const root = f.initRepo(".");
      const service = f.initRepo("service");
      const dependencyPaths = [
        "package.json",
        "bun.lock",
        "apps/web/bun.lockb",
        "pnpm-lock.yaml",
        "app/package-lock.json",
        "yarn.lock",
        "backend/go.mod",
        "go.sum",
        "python/pyproject.toml",
        "uv.lock",
        "poetry.lock",
        "python/requirements-dev.txt",
        "rust/Cargo.toml",
        "Cargo.lock",
        "images/Dockerfile.dev",
        "Makefile",
        "cli/scripts/build-local.sh",
      ];
      commitFiles(f, root, [
        ...dependencyPaths,
        "src/index.ts",
        "docs/package.json.md",
        "scripts/rebuild.sh",
        "docs/Dockerfile-notes.md.txt-index/package-notes.md",
        "src/requirements.txt.ts",
      ]);
      commitFiles(f, service, ["backend/go.mod", "src/code.py"]);
      const task = f.open(root, "path-hints", "local", [service]);
      const { trace } = configure(
        f,
        [root.name, service.name],
        { prepare: ["second", "first"] },
        {
          service: { prepare: [], environment: "isolated" },
        },
      );
      f.s.privateFile("local/requirements.txt", "uncommitted by design\n");
      root.git("add", "-f", "--", "local/requirements.txt");
      f.s.privateFile("service/uv.lock", "also uncommitted\n");
      const expected: Hint[] = [
        {
          repo: ".",
          configured_environment: "worktree",
          prepare_configured: true,
          prepare_actions: ["second", "first"],
          touched_dependency_or_build_files: [...dependencyPaths].sort(),
          recommendation: "prefer_isolated",
          reason: expect.stringMatching(/dependenc.*build.*changed.*preparation.*isolated/i),
        },
        {
          repo: "service",
          configured_environment: "isolated",
          prepare_configured: false,
          prepare_actions: [],
          touched_dependency_or_build_files: ["backend/go.mod"],
          recommendation: "configure_prepare_or_confirm_worktree",
          reason: expect.stringMatching(/no .*prepar.*configured/i),
        },
      ];
      const report = readiness(f, task);
      expect(report.hints).toHaveLength(2);
      expect(report.hints).toEqual(expect.arrayContaining(expected));
      expect(readiness(f, task)).toEqual(report);
      expect(readiness(f, task, root).hints).toEqual([expected[0]]);
      expect(readiness(f, task, service).hints).toEqual([expected[1]]);
      expect(trace()).toEqual([]);
    });
  },
  timeout,
);

test(
  "R03 only current matching full passes suppress hints, including after a newer failure on the same SHA",
  () => {
    withLifecycle(candidate, (f) => {
      const [service, sibling] = ["service", "sibling"].map(f.initRepo);
      const task = f.open(service, "receipt-hints", "local", [sibling]);
      const { input, flag, trace } = configure(f, [service.name, sibling.name], {
        prepare: ["first"],
        environment: "isolated",
      });
      const hinted = () =>
        readiness(f, task)
          .hints.map(({ repo }) => repo)
          .sort();
      expect(hinted()).toEqual(["service", "sibling"]);
      expect(success(full(f, task, service))).toMatchObject({ ok: true, head: service.head() });
      expect(hinted()).toEqual(["sibling"]);
      expect(readiness(f, task, service).hints).toEqual([]);
      expect(success(task.targeted(sibling))).toMatchObject({ ok: true });
      expect(hinted()).toEqual(["sibling"]);
      writeFileSync(flag, "fail");
      expect(full(f, task, sibling).code).toBe(1);
      expect(hinted()).toEqual(["sibling"]);
      rmSync(flag);
      expect(success(full(f, task, sibling))).toMatchObject({ ok: true, head: sibling.head() });
      expect(hinted()).toEqual([]);

      // A different offline reuse key allows a new full run at the same policy and SHA.
      const original = task
        .evidence()
        .filter((e) => e.repo === service.name && e.receipt.kind === "verify")
        .at(-1)!;
      writeFileSync(flag, "fail");
      expect(full(f, task, service, "--offline").code).toBe(1);
      const failure = task
        .evidence()
        .filter((e) => e.repo === service.name && e.receipt.kind === "verify")
        .at(-1)!;
      expect(failure).toMatchObject({
        sha: original.sha,
        receipt: { status: "fail", meta: { policy_sha256: original.receipt.meta.policy_sha256 } },
      });
      expect(failure.seq).toBeGreaterThan(original.seq);
      expect(hinted()).toEqual(["service"]);
      rmSync(flag);
      const before = trace().length;
      expect(success(full(f, task, service))).toMatchObject({ ok: true, head: service.head() });
      expect(trace()).toHaveLength(before + 2);
      expect(hinted()).toEqual([]);

      commitFiles(f, sibling, ["src/advanced.ts"]);
      expect(hinted()).toEqual(["sibling"]);
      expect(success(full(f, task, sibling))).toMatchObject({ ok: true, head: sibling.head() });
      expect(hinted()).toEqual([]);
      writeFileSync(input, "new policy input at the same revisions");
      expect(hinted()).toEqual(["service", "sibling"]);
      for (const repo of [service, sibling]) expect(success(full(f, task, repo))).toMatchObject({ ok: true });
      expect(hinted()).toEqual([]);
    });
  },
  timeout,
);

test(
  "R04 querying hints preserves the legacy readiness report and remains read-only when the diff is unavailable",
  () => {
    withLifecycle(candidate, (f) => {
      const repo = f.initRepo("service");
      const other = f.initRepo("sibling");
      const task = f.open(repo, "read-only-hints", "local", [other]);
      const { trace } = configure(f, [repo.name, other.name], { environment: "worktree", prepare: [] });
      const snapshot = () => ({
        task: task.status(),
        config: f.s.read(configPath),
        repos: [repo, other].map((r) => [r.head(), r.git("status", "--porcelain=v1")]),
        trace: trace(),
      });
      const assertLegacyText = (target: Repo) => {
        const report = readiness(f, task, target);
        const text = f.call("ledger", "readiness", task.id, "--repo", target.name);
        expect(text.code).toEqual(report.code);
        expect(text.out.trimEnd().split("\n")).toEqual([
          task.id + (report.gate.ready ? " · READY" : " · NOT READY"),
          "Endpoint local · freeze " + report.gate.freeze_seq,
          target.name + ":" + target.branch + " @ " + target.head(),
          ...report.gate.missing.map((gap: string) => "- " + gap),
        ]);
        return report;
      };

      const initial = snapshot();
      const missing = assertLegacyText(repo);
      expect(missing.code).toBe(1);
      expect(missing.gate.missing.join(" ")).toContain("Missing completed verification");
      expect(missing.hints[0].reason).toMatch(/no .*dependenc.*build files changed/i);
      expect(snapshot()).toEqual(initial);

      const realGit = f.s.ok(["/bin/sh", "-c", "command -v git"]).trim();
      const git = join(f.s.bin, "git");
      const diffProbe = join(f.s.root, "unavailable-diff");
      // Fail the real base..head comparison while other Git queries continue against the same objects.
      writeFileSync(
        git,
        `#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = "${repo.base}..${repo.head()}" ]; then
    printf "attempted\\n" >> "${diffProbe}"
    exit 128
  fi
done
exec "${realGit}" "$@"
`,
        { mode: 0o755 },
      );
      try {
        const fault = assertLegacyText(repo);
        expect(readFileSync(diffProbe, "utf8")).toContain("attempted");
        expect(fault.gate).toEqual(missing.gate);
        expect(fault.code).toEqual(missing.code);
        for (const hint of fault.hints) {
          expect(hint.reason).toMatch(/unavailable|unable|unknown|cannot|insufficient/i);
          expect(hint.reason).not.toMatch(/no .*dependenc.*build files changed/i);
        }
        expect(snapshot()).toEqual(initial);
      } finally {
        rmSync(git);
      }

      expect(success(full(f, task, repo))).toMatchObject({ ok: true });
      const verified = snapshot();
      const noReview = assertLegacyText(repo);
      expect(noReview.code).toBe(1);
      expect(noReview.hints).toEqual([]);
      expect(noReview.gate.missing.join(" ")).toContain("Independent review evidence required");
      expect(snapshot()).toEqual(verified);
      task.review(repo);
      const reviewed = snapshot();
      const ready = assertLegacyText(repo);
      expect(ready.code).toBe(0);
      expect(ready.gate.missing).toEqual([]);
      expect(ready.hints).toEqual([]);
      expect(snapshot()).toEqual(reviewed);
    });
  },
  timeout,
);
