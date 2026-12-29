import { expect, test } from "bun:test";
import { snapshot } from "../helpers/ledger-snapshot";
import { refusal } from "../helpers/lifecycle-fixture";
import { childSession, parentSession, withParentFixture } from "../ledger/parent-fixture";
import {
  branchRef,
  deny,
  failedDefault,
  failedFat,
  fetchRef,
  gitState,
  guard,
  mountArgs,
  openOn,
  prepareChild,
  protectedTarget,
  recordGit,
} from "./default-branch-fixture";

const protectedBranch = (branch: string) =>
  new RegExp(`(?:protected|default branch).*${branch}|${branch}.*protected`, "i");
const localOnly = { "*": { exit: 3, stderr: "Unexpected remote query" } };
const push = (remote: string, branch: string) => `git push '${remote}' HEAD:${branchRef(branch)}`;
const proof = (branch: string, sha: string) => `ref: ${branchRef(branch)}\tHEAD\n${sha}\tHEAD\n`;
const interrogate = (remote: string) => ["ls-remote", "--symref", "--", remote, "HEAD"];

test(
  "T01/T07 local Guard accepts fat and protects the complete default name without remote calls",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f);
      app.git("config", "push.default", "upstream");
      app.git("config", "branch.fat.remote", "origin");
      const git = recordGit(f, localOnly);
      for (const branch of ["fat", "trunk", "release/trunk"]) {
        if (branch === "release/trunk") {
          app.git("branch", branch, app.base);
          app.git("update-ref", fetchRef("origin", branch), app.base);
          app.git("symbolic-ref", fetchRef("origin", "HEAD"), fetchRef("origin", branch));
        }
        const allowed = branch === "fat";
        app.git("switch", branch);
        const before = gitState(f, app);
        git.reset();
        for (const command of ["git merge fat", "git pull origin fat", push("origin", branch)]) {
          const result = guard(f, app, command);
          if (allowed) expect(result.decision, result.text).toBeUndefined();
          else deny(result, protectedTarget(branch));
        }
        app.git("switch", "fat");
        app.git("config", "branch.fat.merge", branchRef(branch));
        const implicit = guard(f, app, "git push");
        if (allowed) expect(implicit.decision, implicit.text).toBeUndefined();
        else deny(implicit, protectedTarget(branch));
        app.git("switch", branch);
        git.expectLocal();
        expect(gitState(f, app)).toEqual(before);
      }
    }),
  30_000,
);

for (const entry of ["attach", "open", "reopen", "attach without origin"] as const) {
  test(
    `T01/T07 ${entry} checks local defaults without remote calls or rejected writes`,
    () =>
      withParentFixture((f) => {
        const app = f.repo("app", entry === "reopen" ? "integration" : "trunk");
        app.git("branch", "fat", app.base);
        f.open(parentSession, "parent");
        if (entry === "attach" || entry === "attach without origin")
          f.open(childSession, "child", "local", "--parent", "parent");
        if (entry === "attach without origin") {
          app.git("config", "init.defaultBranch", "trunk");
          app.git("remote", "remove", "origin");
        }
        if (entry === "reopen") {
          app.git("switch", "-c", "trunk");
          openOn(f, app, "trunk");
          f.ledger(
            childSession,
            "close",
            "child",
            "--force-incomplete",
            "--reason",
            "Fixture closure",
            "--no-archive",
          );
          app.git("update-ref", fetchRef("origin", "trunk"), app.base);
          app.git("symbolic-ref", fetchRef("origin", "HEAD"), fetchRef("origin", "trunk"));
        }
        const args = (branch: string) =>
          entry === "open"
            ? [
                "open",
                "child",
                "--title",
                "child",
                "--endpoint",
                "local",
                "--parent",
                "parent",
                ...mountArgs(app, branch),
              ]
            : entry === "reopen"
              ? ["reopen", "child", "--reason", "Fixture reopen"]
              : ["attach", "child", ...mountArgs(app, branch)];
        const git = recordGit(f, localOnly);
        const rejected = "trunk";
        const before = gitState(f, app);
        f.reject(protectedBranch(rejected), childSession, ...args(rejected));
        git.expectLocal();
        expect(gitState(f, app)).toEqual(before);
        if (entry === "reopen")
          app.git("symbolic-ref", fetchRef("origin", "HEAD"), fetchRef("origin", "integration"));
        const branch = entry === "reopen" ? "trunk" : "fat";
        app.git("switch", branch);
        git.reset();
        const result = f.ledger(childSession, ...args(branch));
        git.expectLocal();
        expect(f.status("child")).toMatchObject({
          task: { status: "OPEN" },
          repos: [{ repo: "app", branch }],
        });
        if (entry === "reopen")
          expect(result).toMatchObject({ event: { event_type: "TASK_REOPENED", session_id: childSession } });
      }),
    30_000,
  );
}

test(
  "T04 push uses local same-address proof or queries only the actual push destination",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f, "fetch-base");
      const target = f.repo("other", "trunk");
      const head = target.commit("trunk", "destination-progress");
      target.git("push", "origin", "trunk");
      expect(head).not.toBe(app.base);
      const git = recordGit(f, localOnly);
      function check(remote: string, branch: string, destination?: string) {
        git.reset();
        expect(guard(f, app, push(remote, "fat")).decision).toBeUndefined();
        deny(guard(f, app, push(remote, branch)), protectedTarget(branch));
        if (destination)
          expect(git.defaultCalls().map((argv) => argv.slice(argv.indexOf("ls-remote")))).toEqual([
            interrogate(destination),
            interrogate(destination),
          ]);
        else git.expectLocal();
      }
      app.git("config", "remote.origin.pushurl", app.bare);
      check("origin", "fetch-base");
      const alienRule = `url.${target.bare}.pushInsteadOf`;
      app.git("config", alienRule, "https://never-matches.invalid/");
      app.git("config", "--unset", "remote.origin.pushurl");
      check("origin", "fetch-base");
      app.git("remote", "add", "backup", target.bare);
      app.git("fetch", "backup");
      app.git("symbolic-ref", fetchRef("backup", "HEAD"), fetchRef("backup", "trunk"));
      check("backup", "trunk");
      app.git("symbolic-ref", "--delete", fetchRef("backup", "HEAD"));
      git.reset();
      deny(guard(f, app, push("backup", "fat")), failedDefault);
      expect(git.defaultDestinations()).toEqual([target.bare]);
      check("origin", "fetch-base");

      git.replies({ [target.bare]: { stdout: proof("trunk", head) }, "*": { exit: 3 } });
      app.git("config", "remote.origin.pushurl", target.bare);
      check("origin", "trunk", target.bare);
      app.git("config", "--unset", "remote.origin.pushurl");
      app.git("config", alienRule, app.bare);
      check("origin", "trunk", target.bare);
      app.git("config", "--unset", alienRule);
      check(target.bare, "trunk", target.bare);

      app.git("config", "remote.origin.pushurl", target.bare);
      app.git("branch", "trunk", app.base);
      app.git("switch", "trunk");
      const before = gitState(f, app);
      f.reject(protectedBranch("trunk"), childSession, "attach", "child", ...mountArgs(app, "trunk"));
      expect(gitState(f, app)).toEqual(before);
      for (const command of ["git merge fat", "git pull origin fat"]) {
        git.reset();
        deny(guard(f, app, command), protectedTarget("trunk"));
        app.git("switch", "fat");
        expect(guard(f, app, command).decision).toBeUndefined();
        app.git("switch", "trunk");
        expect(git.defaultDestinations()).toEqual([target.bare, target.bare]);
      }
      app.git("switch", "fat");
      git.reset();
      f.ledger(childSession, "attach", "child", ...mountArgs(app, "fat"));
      expect(git.defaultDestinations()).toEqual([target.bare]);
    }),
  45_000,
);

test(
  "T05 invalid refs and remote proofs fail closed while a restored proof works",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f);
      app.git("branch", "main", app.base);
      const headRef = fetchRef("origin", "HEAD");
      app.git("symbolic-ref", "--delete", headRef);
      const git = recordGit(f);
      for (const configure of [
        () => {},
        () => app.git("symbolic-ref", headRef, fetchRef("origin", "missing")),
        () => {
          app.git("symbolic-ref", "--delete", headRef);
          app.git("update-ref", headRef, app.base);
        },
        () => {
          app.git("update-ref", "--no-deref", "-d", headRef);
          app.git("update-ref", fetchRef("backup", "main"), app.base);
          app.git("symbolic-ref", headRef, fetchRef("backup", "main"));
        },
      ]) {
        configure();
        git.reset();
        expect(guard(f, app, push("origin", "fat")).decision).toBeUndefined();
        deny(guard(f, app, push("origin", "trunk")), protectedTarget("trunk"));
        expect(git.defaultDestinations()).toEqual([app.bare, app.bare]);
      }
      for (const reply of [
        { exit: 2, stdout: proof("trunk", app.base) },
        { stdout: `${app.base}\tHEAD\n` },
        { stdout: "ref: refs/heads/trunk\tHEAD\n" },
        { stdout: proof("invalid..branch", app.base) },
      ]) {
        git.replies({ "*": reply });
        deny(guard(f, app, push("origin", "fat")), failedDefault);
      }
      app.git("symbolic-ref", headRef, fetchRef("origin", "trunk"));
      app.git("config", "--add", "remote.origin.pushurl", app.bare);
      const synthetic = "https://example.invalid/write";
      app.git("config", "--add", "remote.origin.pushurl", synthetic);
      git.reset();
      deny(guard(f, app, push("origin", "fat")), /默认分支|destination|目标/);
      git.expectLocal();
      app.git("config", "--unset-all", "remote.origin.pushurl");
      app.git("config", "remote.origin.pushurl", synthetic);
      app.git("config", `url.${app.bare}.insteadOf`, synthetic);
      app.git("config", "url.https://example.invalid/other.insteadOf", app.bare);
      git.reset();
      deny(guard(f, app, push("origin", "fat")), /默认分支|destination|目标/);
      expect(git.defaultCalls()).toEqual([]);
      expect(git.remoteCalls().every((argv) => argv.includes("--get-url"))).toBe(true);
      app.git("config", "--unset", "remote.origin.pushurl");
      app.git("config", "--unset", "url.https://example.invalid/other.insteadOf");
      app.git("config", "--unset", `url.${app.bare}.insteadOf`);
      app.git("config", "remote.origin.mirror", "true");
      git.reset();
      deny(guard(f, app, push("origin", "fat")), /mirror|镜像|无法确定 Git push 目标 ref/i);
      git.expectLocal();
      app.git("config", "--unset", "remote.origin.mirror");
      git.reset();
      expect(guard(f, app, push("origin", "fat")).decision).toBeUndefined();
      git.expectLocal();
    }),
  45_000,
);

test(
  "T06 Guard distinguishes failed proof from unknown targets and keeps private values out of diagnostics",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f);
      app.git("symbolic-ref", "--delete", fetchRef("origin", "HEAD"));
      const secret = ["fixture-token", "private.example.invalid", "/Users/test-person/private"];
      const address = `https://fixture-token@private.example.invalid${secret[2]}`;
      const git = recordGit(f, { "*": { exit: 4, stderr: secret.join(" ") } });
      const cases = ["git merge trunk", "git pull origin trunk", push("origin", "fat")];
      for (const command of cases) {
        const result = guard(f, app, command);
        const reason = deny(result, failedDefault);
        expect(reason).toMatch(failedFat);
        expect(reason).toMatch(/引用|remote set-head origin -a/i);
        for (const value of secret) expect(result.text).not.toContain(value);
      }
      app.git("config", "remote.origin.pushurl", address);
      for (const remote of ["origin", address]) {
        git.reset();
        const result = guard(f, app, push(remote, "fat"));
        const reason = deny(result, failedDefault);
        expect(reason).toMatch(failedFat);
        expect(reason).toMatch(/推送端|推送目的地|push destination|push endpoint/i);
        expect(reason).toMatch(/连接|connect/i);
        expect(reason).not.toMatch(/remote set-head/i);
        for (const value of secret) expect(result.text).not.toContain(value);
        expect(git.defaultDestinations()).toEqual([address]);
      }
      for (const [command, cwd] of [
        ['git push "$REMOTE" HEAD:fat', app.dir],
        ["git merge trunk", app.dir + "/missing"],
        ["cd .. && git merge trunk", app.dir],
      ]) {
        const reason = deny(
          guard(f, app, command, cwd),
          /无法确定 Git 写入参数|目标|独立命令|target|separate/i,
        );
        expect(reason).not.toMatch(failedDefault);
      }
      app.git("config", "--unset", "remote.origin.pushurl");
      app.git("symbolic-ref", fetchRef("origin", "HEAD"), fetchRef("origin", "trunk"));
      deny(guard(f, app, push("origin", "trunk")), protectedTarget("trunk"));
    }),
  30_000,
);

test(
  "T08 Guard shares its 7000 ms budget across two slow default queries",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f);
      const other = f.repo("other", "trunk");
      app.git("symbolic-ref", "--delete", fetchRef("origin", "HEAD"));
      app.git("remote", "add", "backup", other.bare);
      const git = recordGit(f);
      const reversible = (delay: number, sha = app.base) => ({ delay, stdout: proof("trunk", sha) });
      git.replies({ [app.bare]: reversible(3500), [other.bare]: reversible(3500, other.base) });
      const command = push("origin", "fat");
      const slow = guard(f, app, command);
      expect(slow.decision, slow.text).toBeUndefined();
      expect(slow.elapsed).toBeGreaterThanOrEqual(3500);
      expect(slow.elapsed).toBeLessThan(7000);
      expect(git.defaultDestinations()).toEqual([app.bare]);
      const multiple = `${command} && ${push("backup", "fat")}`;
      git.replies({ [app.bare]: reversible(50), [other.bare]: reversible(50, other.base) });
      git.reset();
      const both = guard(f, app, multiple);
      expect(both.decision, both.text).toBeUndefined();
      expect(git.defaultDestinations()).toEqual([app.bare, other.bare]);
      git.replies({ [app.bare]: reversible(4000), [other.bare]: reversible(4000, other.base) });
      git.reset();
      const shared = guard(f, app, multiple);
      expect(deny(shared, /超时|timed? ?out/i)).toMatch(failedFat);
      expect(git.defaultDestinations()).toEqual([app.bare, other.bare]);
      expect(shared.elapsed).toBeGreaterThanOrEqual(4000);
      const withStartupJitter = 7500;
      expect(shared.elapsed).toBeLessThan(withStartupJitter);
      git.replies({ [app.bare]: reversible(8000) });
      git.reset();
      const single = guard(f, app, command);
      expect(deny(single, /超时|timed? ?out/i)).toMatch(failedFat);
      expect(single.elapsed).toBeLessThan(withStartupJitter);
      console.info(
        `T08 Guard performance.now ms (7000 budget + 500 startup allowance): single 3500 ms=${slow.elapsed.toFixed(1)}, sequential 50 ms + 50 ms=${both.elapsed.toFixed(1)}, sequential 4000 ms + 4000 ms=${shared.elapsed.toFixed(1)}, single 8000 ms=${single.elapsed.toFixed(1)}`,
      );
    }),
  35_000,
);

test(
  "T08 CLI default timeout accepts a slow proof and refuses incomplete writes before retry",
  () =>
    withParentFixture((f) => {
      f.config.extensions.delivery.endpoint = "push";
      f.configure();
      const app = f.repo("app", "trunk");
      app.git("branch", "fat", app.base);
      app.commit("fat", "slow-short-progress");
      app.git("push", "origin", `${app.base}:${branchRef("fat")}`);
      f.open(parentSession, "parent");
      app.git("symbolic-ref", "--delete", fetchRef("origin", "HEAD"));
      const git = recordGit(f);
      const setDelay = (delay: number) =>
        git.replies({ [app.bare]: { delay, stdout: proof("trunk", app.base) } });
      const initial = gitState(f, app);
      // Preserve the complete rejection transaction budget, including both
      // snapshots; record probe timing separately for diagnosing CI contention.
      function rejectProof(diagnostic: RegExp, ...args: string[]) {
        git.reset();
        const outerStart = performance.now();
        const before = snapshot(f.s.work);
        const started = Date.now();
        const result = f.call(childSession, ...args);
        const ended = Date.now();
        refusal(result, diagnostic);
        expect(snapshot(f.s.work)).toEqual(before);
        const elapsed = performance.now() - outerStart;
        const probes = git.defaultStarted();
        expect(probes).toHaveLength(1);
        expect(git.defaultDestinations()).toEqual([app.bare]);
        const proofElapsed = ended - probes[0];
        console.info(
          `T08 CLI end to end ${elapsed.toFixed(1)}ms, command ${ended - started}ms, proof to exit ${proofElapsed}ms`,
        );
        expect(proofElapsed).toBeGreaterThan(9500);
        expect(proofElapsed).toBeLessThan(10_500);
        expect(elapsed).toBeLessThan(12_500);
        return elapsed;
      }
      setDelay(10_500);
      const rejected = rejectProof(
        /default branch|timeout|默认分支|超时/i,
        "open",
        "child",
        "--title",
        "child",
        "--endpoint",
        "push",
        "--parent",
        "parent",
        ...mountArgs(app, "fat"),
      );
      expect(gitState(f, app)).toEqual(initial);
      setDelay(9000);
      const retry = performance.now();
      openOn(f, app, "fat");
      const accepted = performance.now() - retry;
      expect(accepted).toBeGreaterThanOrEqual(9000);
      expect(f.status("child").repos).toMatchObject([{ repo: "app", branch: "fat" }]);
      f.completeEvidence(childSession, "child", app, "fat");
      const exact = [
        "runbook",
        "create",
        "--task",
        "child",
        "--title",
        "Fixture authorization",
        "--exact",
        "--push",
        "app:fat",
      ];
      setDelay(10_500);
      const exactRejected = rejectProof(/unresolved target branch refs\/heads\/fat/i, ...exact);
      expect(gitState(f, app)).toEqual(initial);
      setDelay(0);
      expect(f.ledger(childSession, ...exact)).toMatchObject({ status: "PENDING" });
      expect(gitState(f, app)).toEqual(initial);
      console.info(
        `T08 CLI performance.now ms: open with 10500 ms delay rejected in ${rejected.toFixed(1)}, open with 9000 ms delay accepted in ${accepted.toFixed(1)}, exact authorization with 10500 ms delay rejected in ${exactRejected.toFixed(1)}`,
      );
    }),
  50_000,
);

test(
  "S02 child merge and pull diagnostics preserve checked-target and protected-branch decisions",
  () =>
    withParentFixture((f) => {
      const app = prepareChild(f);
      f.config.guard.protected_branches = ["release/locked"];
      f.configure();
      for (const branch of ["main", "release/locked"]) app.git("branch", branch, app.base);
      const before = gitState(f, app);
      const missing = app.dir + "/missing-checkout";
      f.s.privateFile("uninitialized/fixture.txt", "No Git checkout here.\n");
      const noHead = f.s.work + "/uninitialized";
      for (const operation of ["merge trunk", "pull origin trunk"]) {
        expect(guard(f, app, "git " + operation).decision).toBeUndefined();
        for (const command of [
          "git switch trunk && git " + operation,
          "git -C '" + missing + "' " + operation,
          "git -C '" + noHead + "' " + operation,
          "git worktree add --detach '" + missing + "' HEAD && git -C '" + missing + "' " + operation,
        ]) {
          const reason = deny(guard(f, app, command), /目标.*尚未创建.*同一命令链.*前序.*改变/);
          expect(reason).toMatch(/先单独.*检出.*worktree.*再单独.*合并.*拉取/);
        }
        const reason = deny(guard(f, app, "git " + operation, missing), /目标.*尚未创建/);
        expect(reason).toMatch(/先单独.*检出.*worktree.*再单独.*合并.*拉取/);
      }
      expect(gitState(f, app)).toEqual(before);
      for (const branch of ["main", "trunk", "release/locked"]) {
        app.git("switch", branch);
        for (const operation of ["merge fat", "pull origin fat"])
          deny(guard(f, app, "git " + operation), protectedTarget(branch));
      }
      app.git("switch", "fat");
      expect(gitState(f, app)).toEqual(before);
    }),
  30_000,
);
