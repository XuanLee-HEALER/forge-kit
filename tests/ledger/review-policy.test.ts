import { confirmFixtureSpec } from "../helpers/spec-confirmation";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parse, stringify } from "yaml";
import { releaseCLI } from "../helpers/historical-kit";
import { withReviewDelivery } from "../helpers/review-delivery";
import { refusal, success, withLifecycle } from "../helpers/lifecycle-fixture";
import { verify, verifyAfterRefreeze, type Fixture, type Repo } from "../helpers/evidence-fixture";
import { sandbox, type Sandbox } from "../helpers/sandbox";
import { reviewSession } from "../helpers/review-session";

const release = sandbox();
const timeout = 60_000;
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => {
  release.cleanup();
  expect(existsSync(release.root)).toBe(false);
});

function configureReview(s: Sandbox, review?: unknown) {
  const path = ".workbench/workbench.yaml";
  const config = parse(s.read(path));
  const extensions = (config.extensions ??= {});
  if (review === undefined) delete extensions.review;
  else extensions.review = review;
  s.privateFile(path, stringify(config));
}

const showReview = ["instance", "show", "review", "default", "--json"];
function doctor(f: Fixture) {
  return f.call("doctor", f.s.work, "--json");
}

function withVerifiedStages(run: (f: Fixture) => void) {
  withLifecycle(candidate, (f) => {
    f.configure({ passes: true });
    run(f);
  });
}

const fullRoles = ["business", "quality", "business", "comments"];
const allReposRules = [
  { role: "quality", globs: ["api/*.ts"] },
  { role: "comments", globs: ["shared/*.ts"], repos: [] },
];

test(
  "C1 instance review lookup deduplicates ordered roles and accepts optional repository selectors",
  () => {
    withVerifiedStages((f) => {
      f.initRepo("service");
      f.initRepo("sibling");
      configureReview(f.s, { required_roles: { full: fullRoles }, role_triggers: allReposRules });
      const policy = success(f.call(...showReview));
      expect(policy).toMatchObject({ kind: "review", id: "default" });
      expect(policy.value.required_roles.full).toEqual(["business", "quality", "comments"]);
      expect(
        policy.value.role_triggers.map(
          ({ role, globs, repos }: { role: string; globs: string[]; repos?: string[] }) => ({
            role,
            globs,
            repos: repos ?? [],
          }),
        ),
      ).toEqual(allReposRules.map((rule) => ({ ...rule, repos: [] })));
      expect(success(doctor(f)).ok).toBe(true);

      configureReview(f.s);
      expect(success(f.call("instance", "list", "--json"))).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "verification", id: "default" })]),
      );
      expect(success(doctor(f)).ok).toBe(true);
    });
  },
  timeout,
);

test(
  "C2 instance review lookup and doctor identify each invalid configuration field",
  () => {
    withVerifiedStages((f) => {
      f.initRepo("service");
      f.initRepo("sibling");
      const valid = { required_roles: { full: fullRoles }, role_triggers: allReposRules };
      configureReview(f.s, valid);
      expect(success(f.call(...showReview)).value.required_roles.full).toContain("quality");
      expect(success(doctor(f)).ok).toBe(true);

      const cases: [string, unknown, RegExp][] = [
        ["review is not an object", [], /extensions\.review\b/],
        ["required_roles is not a mapping", { ...valid, required_roles: [] }, /review\.required_roles\b/],
        [
          "unknown depth",
          { ...valid, required_roles: { mini: ["quality"] } },
          /required_roles[^\n]*\bmini\b/,
        ],
        [
          "conflicting depth names",
          { ...valid, required_roles: { targeted: ["quality"], light: ["quality"] } },
          /required_roles[^\n]*(?:targeted[^\n]*light|light[^\n]*targeted)/,
        ],
        ["empty role list", { ...valid, required_roles: { full: [] } }, /required_roles\.full\b/],
        [
          "role list is not an array",
          { ...valid, required_roles: { full: "quality" } },
          /required_roles\.full\b/,
        ],
        ["unknown role", { ...valid, required_roles: { full: ["unknown"] } }, /required_roles\.full\b/],
        ["role_triggers is not an array", { ...valid, role_triggers: {} }, /review\.role_triggers\b/],
      ];
      const badRules: [string, string, Record<string, unknown>][] = [
        ["missing role", "role", { role: undefined }],
        ["unknown rule role", "role", { role: "unknown" }],
        ["missing glob list", "globs", { globs: undefined }],
        ["empty glob list", "globs", { globs: [] }],
        ["empty glob", "globs", { globs: [""] }],
        ["non-string glob", "globs", { globs: [5] }],
        ["repos is not an array", "repos", { repos: "service" }],
        ["non-string repo", "repos", { repos: [5] }],
      ];
      for (const [name, field, changes] of badRules) {
        cases.push([
          name,
          { ...valid, role_triggers: [allReposRules[0], { ...allReposRules[1], ...changes }] },
          new RegExp(`role_triggers(?:\\[1\\]|\\.1)\\.${field}\\b`),
        ]);
      }
      for (const [name, review, diagnostic] of cases) {
        configureReview(f.s, review);
        const lookup = f.call(...showReview);
        expect(lookup.code, name + "\n" + lookup.out + lookup.err).toBe(1);
        expect(lookup.out + lookup.err, name).toMatch(diagnostic);
        const check = doctor(f);
        expect(check.code, name + "\n" + check.out + check.err).toBe(1);
        const result = JSON.parse(check.out);
        expect(result.ok, name).toBe(false);
        expect(
          result.issues
            .filter((issue: { level: string }) => issue.level === "error")
            .map((issue: { message: string }) => issue.message)
            .join("\n"),
          name,
        ).toMatch(diagnostic);
      }
    });
  },
  timeout,
);

function open(f: Fixture, repo: Repo, id: string, depth = "targeted") {
  return f.call(
    "ledger",
    "open",
    "--id",
    id,
    "--title",
    id,
    "--session-id",
    "fixture-main",
    "--endpoint",
    "local",
    "--repo",
    repo.name,
    "--branch",
    repo.branch,
    "--worktree",
    repo.dir,
    "--base",
    repo.base,
    "--head",
    repo.head(),
    "--depth",
    depth,
  );
}

function freeze(f: Fixture, id: string, depth: "targeted" | "full") {
  const docs = depth === "targeted" ? ["scope.md"] : ["ssot.md", "tech-spec.md", "test-spec.md"];
  for (const doc of docs)
    f.s.privateFile(
      `.workbench/specs/${id}/${doc}`,
      doc === "ssot.md" || doc === "scope.md"
        ? `${doc} for the synthetic change.\n` + "\n\n## Assumptions & Missing Inputs\n- NONE\n"
        : `${doc} for the synthetic change.\n`,
    );
  if (depth === "full") confirmFixtureSpec(f.s.work, id);
  return f.ledger("freeze", id, "--lock-tests", "contract.txt").spec;
}

type ReviewStatus = "pass" | "blocked" | "incomplete";
function review(
  f: Fixture,
  id: string,
  repo: Repo,
  role: string,
  {
    base = repo.base,
    head = repo.head(),
    status = "pass",
    summary = "Reviewed fixed candidate",
  }: { base?: string; head?: string; status?: ReviewStatus; summary?: string } = {},
) {
  const report = f.s.privateFile(`.workbench/runs/${id}/${crypto.randomUUID()}.md`, `${summary}\n`);
  return f.ledger(
    "review-record",
    id,
    "--repo",
    repo.name,
    "--branch",
    repo.branch,
    "--role",
    role,
    "--base",
    base,
    "--head",
    head,
    "--status",
    status,
    ...(status === "blocked" ? ["--risk", "L2"] : []),
    "--summary",
    summary,
    "--report",
    report,
    "--session-id",
    reviewSession(`fixture-${role}`),
  );
}

function binding(repo: Repo, roles: string[]) {
  return { repo: repo.name, branch: repo.branch, head: repo.head(), required_review_roles: roles };
}

type Binding = ReturnType<typeof binding>;
function readiness(s: Sandbox, id: string, ready: boolean, expected: Binding[], repo?: string) {
  const result = s.run([s.forge, "ledger", "readiness", id, ...(repo ? ["--repo", repo] : []), "--json"]);
  expect(result.code, result.out + result.err).toBe(ready ? 0 : 1);
  const view = JSON.parse(result.out) as {
    task_id: string;
    ready: boolean;
    missing: string[];
    bindings: Binding[];
  };
  expect(view).toMatchObject({ task_id: id, ready });
  expect(
    view.bindings.map(({ repo, branch, head, required_review_roles }) => ({
      repo,
      branch,
      head,
      required_review_roles: [...required_review_roles].sort(),
    })),
  ).toEqual(
    expected.map((row) => ({ ...row, required_review_roles: [...row.required_review_roles].sort() })),
  );
  if (ready) expect(view.missing).toEqual([]);
  return view.missing;
}

function onlyGap(gaps: string[]) {
  expect(gaps, gaps.join("\n")).toHaveLength(1);
  return gaps[0];
}

const gapRole = (role: string) => new RegExp(`\\b${role}\\b`);
const interval = (base: string, head: string) =>
  new RegExp(`${base.slice(0, 7)}[a-f0-9]*\\.\\.${head.slice(0, 7)}`);

function change(repo: Repo, path: string, contents: string) {
  const fixturePath = join(repo.dir, path);
  mkdirSync(dirname(fixturePath), { recursive: true });
  writeFileSync(fixturePath, `${contents}\n`);
  repo.git("add", "--", path);
  repo.git("commit", "-m", contents, "--", path);
  return repo.head();
}

test(
  "C3 full and targeted select independent roles while light remains a configuration alias",
  () => {
    withVerifiedStages((f) => {
      const source = f.initRepo("service");
      const status = (id: string) => f.ledger("status", "--task", id, "--json");
      const spec = (id: string) => f.ledger("spec-status", id);
      const make = (id: string, depth: "targeted" | "full") => {
        const repo = f.checkout(source, id, source.head());
        expect(success(open(f, repo, id, depth)).verification_depth).toBe(depth);
        freeze(f, id, depth);
        expect(success(f.call("verify", "--task", id, "--repo", repo.name))).toMatchObject({
          ok: true,
          head: repo.head(),
        });
        return repo;
      };
      configureReview(f.s, { required_roles: { full: ["business"], targeted: ["quality"] } });
      function checkDepth(depth: "full" | "targeted", role: string, other: string) {
        const wrong = make(`${depth}-wrong-role`, depth);
        review(f, wrong.branch, wrong, other);
        expect(onlyGap(readiness(f.s, wrong.branch, false, [binding(wrong, [role])]))).toMatch(gapRole(role));

        const correct = make(`${depth}-correct-role`, depth);
        review(f, correct.branch, correct, role);
        readiness(f.s, correct.branch, true, [binding(correct, [role])]);
        return correct;
      }
      checkDepth("full", "business", "quality");
      const targeted = checkDepth("targeted", "quality", "business");
      const previous = spec(targeted.branch);
      configureReview(f.s, { required_roles: { full: ["business"], light: ["quality"] } });
      expect(spec(targeted.branch)).toEqual(previous);
      expect(status(targeted.branch).task.verification_depth).toBe("targeted");
      readiness(f.s, targeted.branch, true, [binding(targeted, ["quality"])]);

      const alias = make("targeted-via-light", "targeted");
      expect(spec(alias.branch)).toMatchObject({
        state: "FROZEN",
        files: { scope: ".workbench/specs/targeted-via-light/scope.md" },
      });
      expect(status(alias.branch).task.verification_depth).toBe("targeted");
      review(f, alias.branch, alias, "business");
      expect(onlyGap(readiness(f.s, alias.branch, false, [binding(alias, ["quality"])]))).toMatch(
        gapRole("quality"),
      );
      review(f, alias.branch, alias, "quality");
      readiness(f.s, alias.branch, true, [binding(alias, ["quality"])]);
      refusal(open(f, source, "invalid-light", "light"), /invalid verification depth: light/i);
      refusal(f.call("ledger", "spec-status", "invalid-light"), /task not found: invalid-light/i);
      expect(spec(targeted.branch)).toEqual(previous);
    });
  },
  timeout,
);

for (const repos of [undefined, []])
  test(
    `R1 review roles are matched per canonical repo with ${repos ? "empty" : "omitted"} repos`,
    () => {
      withVerifiedStages((f) => {
        const first = f.initRepo("service");
        const second = f.initRepo("sibling");
        for (const repo of [first, second]) {
          change(repo, "api/change.ts", "Change API");
          change(repo, "shared/change.ts", "Change shared code");
        }
        configureReview(f.s, {
          required_roles: { targeted: ["business"] },
          role_triggers: [
            { role: "quality", globs: ["api/*.ts"], repos: [first.name] },
            { role: "quality", globs: ["api/change.ts"], repos: [first.name] },
            { role: "comments", globs: [`${second.name}/api/*.ts`] },
            { role: "simplify", globs: ["shared/*.ts"], ...(repos && { repos }) },
            { role: "comments", globs: ["unrelated/*.ts"], repos: [first.name] },
          ],
        });
        const task = f.open(first, "per-repo", "local", [second]);
        for (const repo of [first, second]) {
          verify(f, task, repo);
          review(f, task.id, repo, "business");
          review(f, task.id, repo, "simplify");
        }
        review(f, task.id, first, "quality");
        const a = binding(first, ["business", "quality", "simplify"]);
        const b = binding(second, ["business", "comments", "simplify"]);
        readiness(f.s, task.id, true, [a], first.name);
        const localGap = onlyGap(readiness(f.s, task.id, false, [b], second.name));
        expect(localGap).toContain(`${second.name}:${second.branch}`);
        expect(localGap).toMatch(gapRole("comments"));
        expect(localGap).toContain("api/change.ts");
        expect(localGap).not.toContain("shared/change.ts");
        expect(readiness(f.s, task.id, false, [a, b])).toEqual([localGap]);
        review(f, task.id, second, "comments");
        readiness(f.s, task.id, true, [a, b]);
      });
    },
    timeout,
  );

test(
  "R2 committed net changes alone trigger role routing and empty candidate diffs still block",
  () => {
    withVerifiedStages((f) => {
      const service = f.initRepo("service");
      // Start from the fixture's initial commit and track an API file in this task's baseline.
      const repo = f.checkout(service, "net-changes", service.base);
      const base = change(repo, "api/tracked.ts", "Baseline API");
      const target = { ...repo, base };
      const reverted = change(repo, "api/transient.ts", "Temporary API");
      repo.git("revert", "--no-edit", reverted);
      const net = change(repo, "app.txt", "Actual candidate");
      configureReview(f.s, {
        required_roles: { targeted: ["business"] },
        role_triggers: [
          { role: "comments", globs: ["api/transient.ts"] },
          { role: "quality", globs: ["api/tracked.ts"] },
        ],
      });
      const task = f.open(target, "net-changes");
      verify(f, task);
      writeFileSync(join(repo.dir, "api/tracked.ts"), "Uncommitted API\n");
      expect(repo.git("diff", "--name-only", base, net)).toBe("app.txt");
      expect(repo.git("diff", "--name-only", net)).toBe("api/tracked.ts");
      const gap = onlyGap(readiness(f.s, task.id, false, [binding(target, ["business"])]));
      expect(gap).toMatch(gapRole("business"));
      expect(gap).not.toMatch(/api\/(?:tracked|transient)\.ts/);
      review(f, task.id, target, "business");
      readiness(f.s, task.id, true, [binding(target, ["business"])]);

      writeFileSync(join(repo.dir, "api/tracked.ts"), "Baseline API\n");
      repo.git("revert", "--no-edit", net);
      expect(repo.git("diff", "--name-only", base, repo.head())).toBe("");
      expect(repo.head()).not.toBe(base);
      verify(f, task);
      const empty = onlyGap(readiness(f.s, task.id, false, [binding(target, ["business"])]));
      expect(empty).toMatch(/trees are identical|empty.*diff/i);
      expect(empty).not.toMatch(/api\/(?:tracked|transient)\.ts/);
    });
  },
  timeout,
);

for (const shape of ["adjacent", "overlapping"])
  test(
    `E1 ${shape} evidence closes one role’s gap and a new HEAD needs both roles again`,
    () => {
      withVerifiedStages((f) => {
        const repo = f.initRepo("service");
        const between = repo.head();
        const prefix = change(repo, "api/change.ts", "Review prefix");
        configureReview(f.s, {
          required_roles: { targeted: ["quality"] },
          role_triggers: [{ role: "comments", globs: ["api/*.ts"] }],
        });
        const task = f.open(repo, `coverage-${shape}`);
        review(f, task.id, repo, "comments");
        const suffix = change(repo, "api/change.ts", "Review missing middle");
        const head = change(repo, "api/change.ts", "Review suffix");
        verify(f, task);
        const required = () => [binding(repo, ["quality", "comments"])];
        review(f, task.id, repo, "quality");
        review(f, task.id, repo, "comments", { base: suffix });
        const gap = onlyGap(readiness(f.s, task.id, false, required()));
        expect(gap).toMatch(gapRole("comments"));
        expect(gap).toMatch(interval(prefix, suffix));
        expect(gap).toContain("api/change.ts");
        expect(gap).not.toMatch(gapRole("quality"));

        // Registration requires the report's end commit to be the checkout's branch tip.
        // Pin the isolated branch to the bridge endpoint, then restore the delivery candidate.
        const ref = `refs/heads/${repo.branch}`;
        repo.git("update-ref", ref, suffix, head);
        try {
          review(f, task.id, repo, "comments", { base: shape === "overlapping" ? between : prefix });
        } finally {
          repo.git("update-ref", ref, head, suffix);
        }
        readiness(f.s, task.id, true, required());

        const next = change(repo, "app.txt", "Change unrouted file");
        expect(repo.git("diff", "--name-only", head, next)).toBe("app.txt");
        verify(f, task);
        const diagnostics = readiness(f.s, task.id, false, required()).join("\n");
        expect(diagnostics).toMatch(gapRole("quality"));
        expect(diagnostics).toMatch(gapRole("comments"));
        expect(diagnostics).toMatch(interval(head, next));
        review(f, task.id, repo, "quality", { base: head });
        const remaining = onlyGap(readiness(f.s, task.id, false, required()));
        expect(remaining).toMatch(gapRole("comments"));
        expect(remaining).toMatch(interval(head, next));
        expect(remaining).not.toMatch(gapRole("quality"));
        review(f, task.id, repo, "comments", { base: head });
        readiness(f.s, task.id, true, required());
      });
    },
    timeout,
  );

test(
  "E2 required roles need evidence from the current requirement freeze cycle",
  () => {
    withVerifiedStages((f) => {
      configureReview(f.s, { required_roles: { targeted: ["quality"] } });
      const repo = f.initRepo("service");
      const task = f.open(repo, "review-cycle");
      const oldFreeze = task.status().spec.freeze_seq;
      const prior = review(f, task.id, repo, "quality");
      verify(f, task);
      const required = [binding(repo, ["quality"])];
      readiness(f.s, task.id, true, required);

      const current = task.amend();
      expect(current).toBeGreaterThan(oldFreeze);
      expect(f.ledger("reviews", task.id)).toContainEqual(
        expect.objectContaining({
          seq: prior.seq,
          repo: repo.name,
          branch: repo.branch,
          base: repo.base,
          head: repo.head(),
          role: "quality",
          status: "pass",
        }),
      );
      verifyAfterRefreeze(f, task);
      expect(onlyGap(readiness(f.s, task.id, false, required))).toMatch(gapRole("quality"));
      const fresh = review(f, task.id, repo, "quality");
      expect(fresh.seq).toBeGreaterThan(current);
      readiness(f.s, task.id, true, required);
    });
  },
  timeout,
);

for (const requiredRole of [undefined, "quality"])
  test(
    `E3 a non-required role’s failure still blocks ${requiredRole ? "required-role coverage" : "fallback coverage"}`,
    () => {
      withVerifiedStages((f) => {
        const repo = f.initRepo("service");
        configureReview(f.s, {
          required_roles: requiredRole ? { targeted: [requiredRole] } : { full: ["business"] },
          role_triggers: [{ role: "comments", globs: ["api/*.ts"] }],
        });
        const task = f.open(repo, "review-failure");
        const required = [binding(repo, requiredRole ? [requiredRole] : [])];
        const role = requiredRole ?? "simplify";
        review(f, task.id, repo, role);
        verify(f, task);
        readiness(f.s, task.id, true, required);

        const issue = review(f, task.id, repo, "comments", {
          status: "blocked",
          summary: "Candidate behavior regressed",
        }).seq;
        const diagnostic = new RegExp(`\\bcomments\\b[^\\n]*#${issue}\\b`);
        expect(onlyGap(readiness(f.s, task.id, false, required))).toMatch(diagnostic);
        const summary = `Confirmed resolution #${issue}`;
        review(f, task.id, repo, "business", { summary });
        expect(onlyGap(readiness(f.s, task.id, false, required))).toMatch(diagnostic);
        review(f, task.id, repo, "comments", { summary });
        readiness(f.s, task.id, true, required);
        expect(
          f.ledger("reviews", task.id).filter((row: { role: string }) => row.role === role),
        ).toHaveLength(1);
      });
    },
    timeout,
  );

test(
  "E4 exact runbook and ship preflight share the public readiness role gap",
  () => {
    withReviewDelivery((f) => {
      const head = f.change("Pinned delivery candidate");
      f.native(f.base, head);
      f.verify();
      const envelope = f.authorize();
      configureReview(f.s, {
        required_roles: { targeted: ["quality"] },
        role_triggers: [{ role: "comments", globs: ["revision.txt"] }],
      });
      const required: Binding[] = [
        { repo: "app", branch: "main", head, required_review_roles: ["quality", "comments"] },
      ];
      const gap = onlyGap(readiness(f.s, f.task, false, required));
      expect(gap).toMatch(gapRole("comments"));
      expect(gap).toContain("revision.txt");
      const create = f.s.run([
        f.s.forge,
        "ledger",
        "runbook",
        "create",
        "--task",
        f.task,
        "--exact",
        "--push",
        "app:main",
        "--title",
        "Fixture push",
      ]);
      expect(create.code, create.out + create.err).toBe(1);
      // Readiness prefixes the repository label. Both gates should carry the same review reason.
      const diagnostic = gap.replace(/^app:main · /, "");
      expect(create.out + create.err).toContain(diagnostic);

      // Exercise rechecking a registered runbook during ship instead of relying on creation-time checks.
      const before = f.deliveryEvents();
      expect(f.blocked(envelope, "run")).toContain(diagnostic);
      expect(f.remote()).toBe(f.base);
      expect(f.status().task.status).toBe("OPEN");
      expect(f.deliveryEvents()).toEqual(before);

      f.native(f.base, head, { role: "comments" });
      readiness(f.s, f.task, true, required);
      const recovered = f.authorize();
      f.eligible(recovered);
      f.deliver(recovered);
    });
  },
  timeout,
);
