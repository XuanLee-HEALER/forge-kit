import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { releaseCLI } from "../helpers/historical-kit";
import { record } from "../helpers/evidence-fixture";
import { refusal, success } from "../helpers/lifecycle-fixture";
import { releaseTag, session, timeout, withRunbook } from "../helpers/runbook-fixture";
import { sandbox } from "../helpers/sandbox";

const release = sandbox();
let candidate: string;
beforeAll(() => {
  candidate = releaseCLI(release);
}, timeout);
afterAll(() => release.cleanup());

test(
  "S01/S02 only a standalone, in-scope production tag push is allowed",
  () =>
    withRunbook(candidate, (r) => {
      const pr = r.makePull(10);
      const id = r.book([pr], "--tag", `service:${releaseTag}:${pr.head}`).runbook_id;
      const repo = r.service.repo;
      const push = r.tagCommand();
      const authorization = /需要当前会话对该标签、仓库和提交的批准/;
      r.tag(pr.head);
      expect(r.deny(push)).toMatch(authorization);
      r.approve(id);

      function allowed() {
        const result = r.s.hook("PreToolUse", {
          cwd: repo.dir,
          session_id: session,
          tool_name: "Bash",
          tool_input: { command: push },
        });
        expect(result.length).toBeGreaterThan(0);
        for (const item of result) {
          expect(item.code, item.text).toBe(0);
          expect(item.text).not.toMatch(/"permissionDecision"\s*:\s*"deny"/);
        }
      }

      allowed();
      for (const compound of [`${push} && true`, `${push}; true`, `${push} | cat`, `${push} > stdout.log`]) {
        const reason = r.deny(compound);
        expect(reason).toMatch(/推送生产标签必须作为独立单条 git push 命令执行/);
        expect(reason).not.toMatch(authorization);
      }
      expect(r.deny(push, repo.dir, "another-session")).toMatch(authorization);
      repo.git("remote", "add", "other", r.service.bare);
      expect(r.deny(r.tagCommand(releaseTag, "other"))).toMatch(authorization);
      const sibling = r.addSibling();
      sibling.repo.git("fetch", repo.dir, pr.head);
      r.tag(pr.head, releaseTag, sibling.repo);
      expect(r.deny(push, sibling.repo.dir)).toMatch(authorization);
      r.tag(repo.base);
      expect(r.deny(push)).toMatch(authorization);
      r.tag(pr.head);
      allowed();
      expect(r.beforeRemote()).toBe("");
    }),
  timeout,
);

test(
  "R1 a single ordinary approval authorizes both same-repository PRs, SQL and a fixed tag",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(11);
      const b = r.makePull(12);
      const book = r.book([a, b], "--sql", r.sqlFlag, "--tag", `service:${releaseTag}:${a.head}`);
      const id = book.runbook_id;
      expect(book.task_ids).toEqual([a.task.id, b.task.id]);
      expect(r.show(id).task_ids).toEqual(book.task_ids);

      r.tag(a.head);
      r.deny(r.tagCommand());
      expect(r.beforeRemote()).toBe("");
      r.approve(id);
      r.deny(r.tagCommand(), r.service.repo.dir, "another-session");
      expect(r.beforeRemote()).toBe("");
      r.withFutureClock(() => r.deny(r.tagCommand()));
      expect(r.beforeRemote()).toBe("");

      r.execute(r.mergeCommand(a));
      r.execute(r.mergeCommand(b));
      expect([r.pull(a.number).state, r.pull(b.number).state]).toEqual(["MERGED", "MERGED"]);
      expect(r.currentMain()).toBe(r.service.repo.head());
      expect(r.service.repo.git("show", `HEAD:${a.file}`)).toBe("Approved feature 11");
      expect(r.service.repo.git("show", `HEAD:${b.file}`)).toBe("Approved feature 12");
      expect(r.sqlLog()).toBe("");
      r.execute(r.sqlCommand);
      expect(r.sqlLog()).toBe("ALTER TABLE fixture ADD COLUMN verified int;\n");

      r.tag(b.head);
      r.deny(r.tagCommand());
      expect(r.beforeRemote()).toBe("");
      r.tag(a.head);
      r.execute(r.tagCommand());
      expect(r.beforeRemote()).toBe(a.head);
      r.f.ledger("runbook", "revoke", id);
      r.deny(r.tagCommand());
      expect(r.beforeRemote()).toBe(a.head);
    }),
  timeout,
);

test(
  "R1 multi-task preflight checks each PR and task before creating an approvable book",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(21);
      const b = r.makePull(22, r.service, "pr", false);
      const single = r.book([a]);
      expect(single.task_id).toBe(a.task.id);
      expect(single.task_ids).toEqual([a.task.id]);
      expect(r.show(single.runbook_id)).toMatchObject({ task_id: a.task.id, task_ids: [a.task.id] });
      const standalone = success(r.create("--pr", `service:${a.number}`));
      expect(r.show(standalone.runbook_id).actions.prs).toHaveLength(1);
      const original = r.list();
      const rejected = (args: string[], message: RegExp) => {
        refusal(r.create(...args), message);
        expect(r.list()).toEqual(original);
      };

      rejected(r.flags([a, b]), /evidence|staging|验收/i);
      record(r.f, b.task, "staging");
      rejected(r.flags([a, b], ...r.afterTag), /prod/i);
      r.f.ledger("retarget", b.task.id, "--endpoint", "prod", "--reason", "Fixture production endpoint");
      const view = r.pull(b.number);
      const attempts = [
        [{ headRefName: "unattached-branch" }, /branch|checkout|分支/i],
        [{ headRefOid: a.head }, /head|验证|verified/i],
        [{ baseRefName: "next" }, /main/i],
        [{ checks: [{ name: "required-fixture", bucket: "fail" }] }, /ci|check/i],
      ] satisfies [Parameters<typeof r.patchPull>[1], RegExp][];
      for (const [patch, message] of attempts) {
        r.patchPull(b.number, patch);
        rejected(r.flags([a, b]), message);
        r.patchPull(b.number, view);
      }
      rejected([...r.flags([a, b]), "--task", "missing-task"], /task|任务/i);
      rejected([...r.flags([a, b]), "--pr", "missing-repo:99"], /repo|仓/i);
      rejected(["--exact", ...r.flags([a, b])], /task|exact|任务/i);
      rejected(["--exact", ...r.flags([a]), ...r.afterTag], /after.merge|exact|tag/i);

      const sibling = r.makePull(23, r.addSibling());
      const book = r.book([a, b, sibling], ...r.afterTag);
      expect(r.show(book.runbook_id)).toMatchObject({ task_ids: [a.task.id, b.task.id, sibling.task.id] });
      expect(book.actions.prs.map((pr: { repo: string; number: number }) => [pr.repo, pr.number])).toEqual([
        ["service", 21],
        ["service", 22],
        ["sibling", 23],
      ]);
    }),
  timeout,
);

test(
  "T01/T02 ordinary approval delegates the pinned merge and distinguishes a number-only PR",
  () =>
    withRunbook(candidate, (r) => {
      const pr = r.makePull(31);
      const book = r.book([pr], ...r.afterTag);
      const platformLog = join(r.s.root, "platform-calls");
      const mergeRequests = () =>
        readFileSync(platformLog, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as string[])
          .filter((args) => args[1] === "merge");
      const targetBefore = r.currentMain();
      const approval = r.approve(book.runbook_id);
      expect(approval).toMatch(/批准状态、会话、有效期和登记动作范围/);
      expect(approval).toMatch(/规范 PR URL、源分支、目标分支、固定 HEAD 和必需检查/);
      expect(approval).toContain("base_oid");
      expect(approval).toContain("gh pr merge <pr> --merge --match-head-commit <head>");
      expect(approval).toMatch(/先核实远端.*无法确认成功再请操作者处理/);
      expect(approval).toMatch(/实际合并结果和远端 main.*proveTagRange/);
      expect(approval).not.toContain("手动合并");
      expect(mergeRequests()).toEqual([]);
      expect(r.currentMain()).toBe(targetBefore);
      expect(r.beforeRemote()).toBe("");

      const view = r.pull(pr.number);
      const args = ["gh", "pr", "merge", view.url, "--merge", "--match-head-commit", pr.head];
      r.execute(args.join(" "));
      expect(mergeRequests()).toEqual([args.slice(1)]);
      const merged = r.currentMain();
      expect(r.pull(pr.number).mergeCommit?.oid).toBe(merged);
      const repo = r.service.repo;
      repo.git("fetch", "origin", "main");
      expect(repo.git("merge-base", pr.head, "origin/main")).toBe(pr.head);
      r.tag(merged);
      r.execute(r.tagCommand());
      expect(r.beforeRemote()).toBe(merged);

      const numberOnly = success(r.create("--pr", `service:${pr.number}`));
      const numberOnlyApproval = r.approve(numberOnly.runbook_id);
      expect(numberOnlyApproval).toContain("没有绑定提交 SHA");
      expect(numberOnlyApproval).not.toContain("--match-head-commit");
      expect(mergeRequests()).toEqual([args.slice(1)]);
      expect(r.currentMain()).toBe(merged);
      expect(r.beforeRemote()).toBe(merged);
    }),
  timeout,
);

test(
  "R2 after-merge scope requires a verifiable same-repository main baseline and matching remote identity",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(41);
      const sibling = r.addSibling();
      const b = r.makePull(42, sibling);
      const history = r.list();
      const rejected = (args: string[], diagnostic: RegExp) => {
        refusal(r.create(...args), diagnostic);
        expect(r.list()).toEqual(history);
      };
      rejected(r.flags([b], ...r.afterTag), /same|repo|pr|仓/i);
      r.patchPull(a.number, { baseRefName: "next" });
      rejected(r.flags([a], ...r.afterTag), /main/i);
      r.patchPull(a.number, { baseRefName: "main" });
      const main = r.service.repo;
      const fetchUrl = main.git("remote", "get-url", "origin");
      const siblingUrl = sibling.repo.git("remote", "get-url", "origin");
      main.git("push", siblingUrl, `+${main.base}:refs/heads/main`);
      main.git("remote", "set-url", "--push", "origin", siblingUrl);
      expect(main.git("ls-remote", "origin", "refs/heads/main").split("\t")[0]).toBe(main.base);
      expect(main.git("ls-remote", siblingUrl, "refs/heads/main").split("\t")[0]).toBe(main.base);
      rejected(r.flags([a], ...r.afterTag), /remote|origin|repo|仓|远端/i);
      main.git("remote", "set-url", "--push", "origin", fetchUrl);
      const baselineMissing = main.git("commit-tree", main.base + "^{tree}", "-m", "Disjoint remote main");
      main.git("push", "origin", `+${baselineMissing}:refs/heads/main`);
      rejected(r.flags([a], ...r.afterTag), /base|ancestor|基线|范围|main/i);
      main.git("push", "origin", `+${main.base}:refs/heads/main`);

      const book = r.book([a], ...r.afterTag);
      const shown = r.show(book.runbook_id);
      expect(shown.actions).toEqual(book.actions);
      expect(JSON.stringify(shown)).toContain(main.base);
      expect(JSON.stringify(shown.actions)).toContain(a.head);
      expect(r.beforeRemote()).toBe("");
    }),
  timeout,
);

test(
  "R3 and R4 a same-repository release allows a real synchronized merge, rejects unproved histories, and recovers",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(51);
      const b = r.makePull(52);
      const main = r.service.repo;
      const book = r.book([a, b], ...r.afterTag);
      r.approve(book.runbook_id);
      const assertDenied = (target: string) => {
        r.tag(target);
        r.deny(r.tagCommand());
        expect(r.beforeRemote()).toBe("");
        expect(r.show(book.runbook_id).status).toBe("APPROVED");
      };

      r.execute(r.mergeCommand(a));
      const firstMerge = r.currentMain();
      assertDenied(firstMerge);
      expect(r.pull(a.number).state).toBe("MERGED");
      expect(r.pull(b.number).state).toBe("OPEN");
      r.execute(r.syncCommand(b), b.repo.dir);
      const syncedHead = b.repo.head();
      expect(syncedHead).not.toBe(b.head);
      expect(r.pull(b.number).headRefOid).toBe(syncedHead);
      const patchId = (head: string) =>
        r.s.ok(["/bin/sh", "-c", `git show ${head} | git patch-id --stable`], main.dir).split(" ")[0];
      expect(patchId(syncedHead)).toBe(patchId(b.head));

      r.execute(r.mergeCommand(b));
      const target = r.currentMain();
      expect(main.git("merge-base", target, main.base)).toBe(main.base);
      expect(main.git("rev-list", "--parents", "-n", "1", target).split(" ")).toHaveLength(3);
      expect(main.git("show", `${target}:${a.file}`)).toBe("Approved feature 51");
      expect(main.git("show", `${target}:${b.file}`)).toBe("Approved feature 52");

      const dirty = r.f.checkout(main, "unapproved", target);
      const unapproved = r.writeCommit(
        dirty,
        "extra.txt",
        "Outside the runbook\n",
        "Unapproved third-party change",
      );
      dirty.git("revert", "--no-edit", unapproved);
      const reverted = dirty.head();
      expect(main.git("rev-parse", reverted + "^{tree}")).toBe(main.git("rev-parse", target + "^{tree}"));
      assertDenied(reverted);

      const dirtySync = r.f.checkout(main, "invalid-sync", syncedHead);
      const extraSync = r.writeCommit(
        dirtySync,
        "sync-extra.txt",
        "Extra sync change\n",
        "Widen synchronized PR",
      );
      assertDenied(extraSync);

      const badTree = main.git("rev-parse", unapproved + "^{tree}");
      const pollutedMerge = main.git(
        "commit-tree",
        badTree,
        "-p",
        firstMerge,
        "-p",
        b.head,
        "-m",
        "Conflict resolution with additional content",
      );
      expect(main.git("rev-list", "--parents", "-n", "1", pollutedMerge)).toContain(b.head);
      assertDenied(pollutedMerge);
      const dropTree = main.git("rev-parse", firstMerge + "^{tree}");
      const dropped = main.git(
        "commit-tree",
        dropTree,
        "-p",
        firstMerge,
        "-p",
        b.head,
        "-m",
        "Merge drops approved file",
      );
      assertDenied(dropped);

      const unrelated = main.git("commit-tree", target + "^{tree}", "-m", "No approved base");
      assertDenied(unrelated);
      r.tag(target);
      r.unavailableLedger(() => {
        r.deny(r.tagCommand());
        expect(r.beforeRemote()).toBe("");
      });

      const gitDir = main.git("rev-parse", "--absolute-git-dir");
      const objectPath = join(gitDir, "objects", b.head.slice(0, 2), b.head.slice(2));
      expect(existsSync(objectPath)).toBe(true);
      const held = join(dirname(objectPath), "held-fixture-object");
      renameSync(objectPath, held);
      try {
        r.deny(r.tagCommand());
        expect(r.beforeRemote()).toBe("");
      } finally {
        renameSync(held, objectPath);
      }

      main.git("tag", "-f", "-a", releaseTag, target, "-m", "Verified release");
      r.offlinePlatform(() => r.execute(r.tagCommand()));
      expect(
        r.s
          .git(r.s.root, "--git-dir", r.service.bare, "rev-parse", `refs/tags/${releaseTag}^{commit}`)
          .trim(),
      ).toBe(target);
      expect(r.pull(b.number).state).toBe("MERGED");
    }),
  timeout,
);

test(
  "R3 tag authorization stays scoped to approved repository, remote and protected tag",
  () =>
    withRunbook(candidate, (r) => {
      const a = r.makePull(61);
      const main = r.service.repo;
      const sibling = r.addSibling();
      const book = r.book([a], ...r.afterTag);
      r.approve(book.runbook_id);
      r.execute(r.mergeCommand(a));
      const target = r.currentMain();
      main.git("remote", "add", "other", sibling.repo.git("remote", "get-url", "origin"));
      r.tag(target);
      r.deny(r.tagCommand(releaseTag, "other"));
      expect(r.beforeRemote(sibling)).toBe("");

      r.tag(sibling.repo.head(), releaseTag, sibling.repo);
      r.deny(r.tagCommand(), sibling.repo.dir);
      expect(r.beforeRemote(sibling)).toBe("");
      r.tag(target, "release-unregistered");
      r.deny(r.tagCommand("release-unregistered"));
      expect(r.beforeRemote(r.service, "release-unregistered")).toBe("");

      r.tag(target, "local-developer-tag");
      r.execute(r.tagCommand("local-developer-tag"));
      expect(r.beforeRemote(r.service, "local-developer-tag")).toBe(target);
    }),
  timeout,
);
