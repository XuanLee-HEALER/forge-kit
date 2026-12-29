import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { sandbox } from "../helpers/sandbox";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { binds, configure, readiness, readyCandidate, record, type Repo } from "../helpers/evidence-fixture";
import { releaseTag, timeout, withRunbook } from "../helpers/runbook-fixture";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

type RunbookFixture = Parameters<Parameters<typeof withRunbook>[1]>[0];

function waves(r: RunbookFixture) {
  const a = r.makePull(81);
  const sibling = r.addSibling();
  const b = r.makePull(82, sibling, "prod", false);
  for (const id of [a.task.id, b.task.id]) {
    r.f.ledger("cancel", id, "--reason", "Fixture attaches both candidates to one task");
  }
  const task = r.f.open(a.repo, "fixture-waves", "prod", [b.repo]);
  readyCandidate(r.f, task);
  record(r.f, task, "staging");

  const kubeLog = join(r.s.root, "kubectl-calls");
  writeFileSync(
    join(r.s.bin, "kubectl"),
    `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(kubeLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`,
    { mode: 0o755 },
  );
  const logs = (path: string): string[][] =>
    existsSync(path)
      ? readFileSync(path, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line))
      : [];
  const merges = () => logs(join(r.s.root, "platform-calls")).filter((args) => args[1] === "merge");
  const kubectl = () => logs(kubeLog);
  const restart = "kubectl -n fixture rollout restart deployment/fixture";
  const aPr = ["--pr", "service:81"];
  const bPr = ["--pr", "sibling:82"];
  const sql = ["--sql", r.sqlFlag];
  const create = (...flags: string[]) => r.create("--task", task.id, ...flags);
  const complete = (id: string) => r.f.ledger("runbook", "complete", id);
  function productionCi(repo: Repo) {
    const lint = r.f.call(
      "verify",
      "--task",
      task.id,
      "--repo",
      repo.name,
      "--kind",
      "lint",
      "--",
      "bun",
      "--version",
    );
    expect(lint.code, lint.err + lint.out).toBe(0);
    const tests = task.targeted(repo);
    expect(tests.code, tests.err + tests.out).toBe(0);
  }
  function productReceipt(repo: Repo, runbookId: string) {
    const receipt = r.f.ledger(
      "record",
      task.id,
      ...binds(repo),
      "--kind",
      "prod",
      "--status",
      "pass",
      "--summary",
      "Fixture checked the target",
      "--meta",
      JSON.stringify({ runbook_id: runbookId }),
    );
    const event = task.evidence().find((event) => event.seq === receipt.seq);
    expect(event).toMatchObject({
      repo: repo.name,
      branch: repo.branch,
      sha: repo.head(),
      receipt: { kind: "prod", status: "pass", meta: { runbook_id: runbookId } },
    });
    return event!;
  }
  function readyB() {
    readyCandidate(r.f, task, b.repo);
    record(r.f, task, "staging", "pass", b.repo);
    productionCi(b.repo);
    expect(readiness(r.f, task, b.repo).ready).toBe(true);
  }
  function assertBlocked(args: string[], diagnostic: RegExp) {
    const before = r.list();
    const effects = [merges(), r.sqlLog(), kubectl(), task.events()];
    refusal(create(...args), diagnostic);
    expect(r.list()).toEqual(before);
    expect([merges(), r.sqlLog(), kubectl(), task.events()]).toEqual(effects);
  }

  productionCi(a.repo);
  expect(readiness(r.f, task, a.repo)).toMatchObject({ ready: true, missing: [] });
  expect(readiness(r.f, task, b.repo).ready).toBe(false);
  return {
    a,
    b,
    sibling,
    task,
    aPr,
    bPr,
    sql,
    create,
    complete,
    readyB,
    productReceipt,
    merges,
    restart,
    kubectl,
    assertBlocked,
  };
}

test(
  "T01 two ordinary waves have independent approvals and preserve target and ledger receipts through close",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      const help = r.f.call("ledger", "runbook", "create", "--help");
      expect(help.code, help.err).toBe(0);
      expect(help.out).toMatch(/--repo <repo> \.\.\.|repeat[^\n]*--repo|--repo[^\n]*repeat/i);

      const first = success(
        w.create("--repo", "service", "--repo", "service", ...w.aPr, ...r.afterTag, ...w.sql),
      );
      expect(first.actions.ordinary_scope.repos).toMatchObject([
        { repo: "service", branch: w.a.repo.branch, head: w.a.head },
      ]);
      expect(first.actions.prs).toMatchObject([
        { repo: "service", number: w.a.number, pin: { head: w.a.head } },
      ]);
      expect(first.actions.after_merge_tags).toMatchObject([
        { repo: "service", tag: releaseTag, prs: [{ number: w.a.number, head: w.a.head }] },
      ]);
      expect(first.actions.tags).toEqual([]);
      expect(first.actions.sql_files).toMatchObject([{ host: "fixture-db.invalid" }]);
      expect(first.actions.kubectl_commands).toEqual([]);

      r.approve(first.runbook_id);
      r.execute(r.mergeCommand(w.a));
      const mergedA = r.currentMain();
      expect(r.pull(w.a.number).mergeCommit).toEqual({ oid: mergedA });
      expect(r.service.repo.git("merge-base", w.a.head, mergedA)).toBe(w.a.head);
      r.tag(mergedA);
      r.execute(r.tagCommand());
      expect(r.beforeRemote()).toBe(mergedA);
      r.execute(r.sqlCommand);
      const sqlReceipt = "ALTER TABLE fixture ADD COLUMN verified int;\n";
      expect(r.sqlLog()).toBe(sqlReceipt);
      expect(w.complete(first.runbook_id).status).toBe("COMPLETED");
      const firstBook = r.show(first.runbook_id);
      const firstReceipt = w.productReceipt(w.a.repo, first.runbook_id);
      w.task.unready(/sibling/);
      expect(w.merges()).toHaveLength(1);

      w.readyB();
      const second = success(
        w.create(
          "--repo",
          "sibling",
          ...w.bPr,
          "--tag",
          `sibling:${releaseTag}:after-merge`,
          "--kubectl",
          w.restart,
        ),
      );
      expect(second.runbook_id).not.toBe(first.runbook_id);
      expect(second.actions.ordinary_scope.repos).toMatchObject([
        { repo: "sibling", branch: w.b.repo.branch, head: w.b.head },
      ]);
      expect(second.actions.prs).toMatchObject([
        { repo: "sibling", number: w.b.number, pin: { head: w.b.head } },
      ]);
      expect(second.actions.kubectl_commands).toEqual([w.restart]);
      expect(second.actions.tags).toEqual([]);
      expect(second.actions.sql_files).toEqual([]);
      const mergeB = r.mergeCommand(w.b, w.sibling.repo);
      r.tag(w.b.head, releaseTag, w.sibling.repo);
      r.deny(r.tagCommand(), w.sibling.repo.dir);
      refusal(r.f.call("ledger", "runbook", "complete", second.runbook_id), /approval/i);
      expect(r.show(second.runbook_id).status).toBe("PENDING");
      expect(r.currentMain(w.sibling)).toBe(w.sibling.repo.base);
      expect(r.beforeRemote(w.sibling)).toBe("");
      expect(w.merges()).toHaveLength(1);
      expect(w.kubectl()).toEqual([]);

      r.approve(second.runbook_id);
      r.execute(mergeB, w.b.repo.dir);
      r.execute(w.restart, w.b.repo.dir);
      const mergedB = r.currentMain(w.sibling);
      expect(r.pull(w.b.number).mergeCommit).toEqual({ oid: mergedB });
      expect(w.sibling.repo.git("merge-base", w.b.head, mergedB)).toBe(w.b.head);
      r.tag(mergedB, releaseTag, w.sibling.repo);
      r.execute(r.tagCommand(), w.sibling.repo.dir);
      expect(r.beforeRemote(w.sibling)).toBe(mergedB);
      expect(w.kubectl()).toEqual([["-n", "fixture", "rollout", "restart", "deployment/fixture"]]);
      expect(w.complete(second.runbook_id).status).toBe("COMPLETED");
      const secondReceipt = w.productReceipt(w.b.repo, second.runbook_id);
      expect(w.task.evidence()).toEqual(expect.arrayContaining([firstReceipt, secondReceipt]));
      expect(r.show(first.runbook_id)).toEqual(firstBook);
      expect(r.currentMain()).toBe(mergedA);
      expect(r.beforeRemote()).toBe(mergedA);
      expect(r.sqlLog()).toBe(sqlReceipt);
      expect(w.merges().map((args) => args[2])).toEqual(["81", "82"]);
      expect(success(w.task.close()).task.status).toBe("CLOSED");
    }),
  150_000,
);

test(
  "T01 repeated --repo includes two distinct ready candidates in one wave",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      w.readyB();
      const book = success(w.create("--repo", "service", "--repo", "sibling", ...w.aPr, ...w.bPr));
      expect(book.actions.ordinary_scope.repos).toMatchObject([
        { repo: "service", branch: w.a.repo.branch, head: w.a.head },
        { repo: "sibling", branch: w.b.repo.branch, head: w.b.head },
      ]);
      expect(book.actions.prs).toMatchObject([
        { repo: "service", number: w.a.number, pin: { head: w.a.head } },
        { repo: "sibling", number: w.b.number, pin: { head: w.b.head } },
      ]);
    }),
  timeout,
);

test(
  "T02 an explicit wave rejects out-of-scope actions, invalid repositories, and incomplete evidence",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      const selected = ["--repo", "service"];
      const control = [...selected, ...w.aPr, ...r.afterTag, ...w.sql];
      success(w.create(...control));
      for (const [flags, message] of [
        [w.bPr, /sibling#82/],
        [["--tag", `sibling:fixture-other:${w.b.head}`], /sibling:fixture-other/],
        [["--tag", "sibling:fixture-after:after-merge"], /sibling:fixture-after/],
        [["--repo", ""], /non.empty.*repo/i],
        [["--repo", "unknown-repo"], /unknown-repo/],
      ] as const) {
        w.assertBlocked([...control, ...flags], message);
      }
      w.assertBlocked(["--repo", "unknown-repo", ...w.sql], /unknown-repo/);
      configure(r.f, ["staging"], {}, ["service", "sibling", "spare"]);
      r.f.initRepo("spare");
      w.assertBlocked(["--repo", "spare", ...w.sql], /not attached[^\n]*spare/i);
      w.assertBlocked([...control, "--repo", "sibling"], /sibling[^\n]*(?:staging|evidence|验收)/i);
      record(r.f, w.task, "staging", "fail");
      w.assertBlocked(control, /service[^\n]*(?:staging|evidence|验收)/i);
    }),
  timeout,
);

test(
  "T02 explicit scope retains checkout, origin, branch, HEAD, associated PR and CI checks",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      const selected = ["--repo", "service", ...w.aPr, ...r.afterTag];
      success(w.create(...selected));
      const pr = r.pull(w.a.number);
      const variants: [Partial<typeof pr>, RegExp][] = [
        [{ headRepositoryOwner: { login: "other-fixture" } }, /origin/i],
        [{ headRefName: "other-branch" }, /attached checkout/i],
        [{ headRefOid: w.a.repo.base }, /HEAD/i],
        [{ baseRefName: "next" }, /targeting main/i],
        [{ url: pr.url.replace(/81$/, "83") }, /pull request.*match/i],
        [{ checks: [{ name: "required-fixture", bucket: "fail" }] }, /required CI/i],
      ];
      for (const [patch, diagnostic] of variants) {
        r.patchPull(w.a.number, patch);
        w.assertBlocked(selected, diagnostic);
        r.patchPull(w.a.number, pr);
      }
      w.assertBlocked(["--repo", "service", ...r.afterTag], /linked open PR.*service/i);
      w.a.repo.git("switch", "--detach", w.a.head);
      w.assertBlocked(selected, /missing.*attached checkout.*service/i);
      w.a.repo.git("switch", w.a.repo.branch);
      success(w.create(...selected));
    }),
  timeout,
);

test(
  "T02 checkout drift and a substituted SQL destination cannot redeem a wave",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      const approved = success(w.create("--repo", "service", ...w.aPr, ...w.sql));
      r.approve(approved.runbook_id);
      r.execute(r.sqlCommand);
      const sqlReceipt = r.sqlLog();
      expect(sqlReceipt).not.toBe("");
      r.f.bump(w.a.repo);
      const evidence = w.task.evidence();
      r.deny(r.sqlCommand);
      refusal(r.f.call("ledger", "runbook", "complete", approved.runbook_id), /HEAD|checkout version/i);
      expect(w.merges()).toEqual([]);
      expect(r.pull(w.a.number).state).toBe("OPEN");
      expect(r.sqlLog()).toBe(sqlReceipt);
      expect(w.task.evidence()).toEqual(evidence);
      w.a.repo.git("reset", "--hard", w.a.head);
      w.complete(approved.runbook_id);

      const replacement = success(w.create("--repo", "service", ...w.sql));
      r.approve(replacement.runbook_id);
      const nextFile = r.s.privateFile(".workbench/runs/fixture/substitute.sql", sqlReceipt);
      r.deny(`psql -h fixture-db.invalid -f "${nextFile}"`);
      expect(r.sqlLog()).toBe(sqlReceipt);
      expect(w.task.evidence()).toEqual(evidence);
      expect(r.show(replacement.runbook_id).status).toBe("APPROVED");
      r.execute(r.sqlCommand);
      expect(r.sqlLog()).toBe(sqlReceipt.repeat(2));
      expect(w.complete(replacement.runbook_id).status).toBe("COMPLETED");
    }),
  timeout,
);

test(
  "T03 implicit scope still checks both checkouts for a shared SQL action and suggests an explicit wave",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      w.assertBlocked(
        [...w.aPr, ...w.sql],
        /readiness has missing evidence:[\s\S]*sibling[\s\S]*--repo <repo>/i,
      );
      const original = success(w.create(...w.aPr));
      expect(original.actions.prs).toMatchObject([{ repo: "service", pin: { head: w.a.head } }]);
      expect(original.actions.ordinary_scope).toBeUndefined();
    }),
  timeout,
);

test(
  "T03 handoff still requires and records the entire two-repository task",
  () =>
    withRunbook(candidate, (r) => {
      const w = waves(r);
      r.f.ledger("pr-sync", w.task.id, "--repo", "service", "--pr", String(w.a.number));
      const handoff = () => r.f.call("ledger", "handoff", w.task.id);
      const before = w.task.events();
      refusal(handoff(), /Verification required.*(?:sibling|staging)/i);
      expect(w.task.status().task.status).toBe("OPEN");
      expect(w.task.events()).toEqual(before);
      w.readyB();
      refusal(handoff(), /pr-sync[^\n]*--repo sibling/);
      r.f.ledger("pr-sync", w.task.id, "--repo", "sibling", "--pr", String(w.b.number));
      const result = success(handoff());
      expect(result.items).toHaveLength(2);
      expect(result.items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ repo: "service", branch: w.a.repo.branch, verified_head: w.a.head }),
          expect.objectContaining({ repo: "sibling", branch: w.b.repo.branch, verified_head: w.b.head }),
        ]),
      );
      expect(w.task.status().task.status).toBe("HANDED_OFF");
    }),
  timeout,
);
